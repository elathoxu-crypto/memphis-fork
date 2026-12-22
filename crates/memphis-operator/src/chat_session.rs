//! Session storage and durable transcript persistence for the native
//! operator runtime.
//!
//! WHY THIS MODULE EXISTS
//! -----------------------
//! `chat.rs` was a 6404-line file holding session storage, streaming
//! guards, the tool catalog, the tool executor and the system prompt in
//! one place. Every concern was reachable from every other, so a change to
//! transcript persistence could not be reviewed without reading tool
//! execution code, and vice versa.
//!
//! This module owns exactly one responsibility: the durable record of a
//! conversation. It reads and writes `operator_chat_messages` and
//! `sessions` in the runtime database and nothing else.
//!
//! The split is mechanical — the code moved here unchanged. The public
//! behaviour is asserted by the existing test suite in `chat.rs` and by
//! the new durability tests in this module.

use std::fs;
use std::path::Path;

use chrono::Utc;
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};

use crate::provider::{ChatMessage, ChatToolCall};
use crate::{ChatTranscriptEntry, OperatorError};

/// Current time in RFC 3339, the format every timestamp in the runtime
/// database uses.
pub(crate) fn utc_now() -> String {
    Utc::now().to_rfc3339()
}

/// Default session used when the operator has not named one.
pub(crate) const DEFAULT_CHAT_SESSION_ID: &str = "primary::operator:local";

#[derive(Debug, Clone, Deserialize)]
pub(crate) struct StoredChatMessage {
    pub(crate) sequence: i64,
    pub(crate) role: String,
    pub(crate) content: String,
    pub(crate) display_content: String,
    pub(crate) tool_call_id: Option<String>,
    pub(crate) tool_name: Option<String>,
    pub(crate) tool_calls_json: Option<String>,
    pub(crate) created_at: String,
    pub(crate) provider: Option<String>,
    pub(crate) model: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
pub(crate) struct MessageToPersist {
    pub(crate) role: &'static str,
    pub(crate) content: String,
    pub(crate) display_content: String,
    pub(crate) tool_call_id: Option<String>,
    pub(crate) tool_name: Option<String>,
    pub(crate) tool_calls_json: Option<String>,
    pub(crate) provider: Option<String>,
    pub(crate) model: Option<String>,
}

/// Covers errors and panics before the normal turn-finalization path. A hard
/// process kill still leaves `running`; the next turn demotes a stale row
/// (see [`STALE_RUNNING_TURN_AGE_MS`]) and reconciles it automatically.
pub(crate) struct RunningCheckpointGuard<'a> {
    conn: &'a Connection,
    id: String,
}

impl<'a> RunningCheckpointGuard<'a> {
    pub(crate) fn new(conn: &'a Connection, id: &str) -> Self {
        Self { conn, id: id.to_string() }
    }
}

impl Drop for RunningCheckpointGuard<'_> {
    fn drop(&mut self) {
        if self.conn.execute(
            "UPDATE operator_turn_checkpoints SET status='interrupted', updated_at=? WHERE id=? AND status='running'",
            params![utc_now(), self.id],
        ).is_err() {
            eprintln!("[recovery] could not mark the turn interrupted; inspect the running checkpoint");
        }
    }
}

pub(crate) fn normalize_session_id(session_id: Option<&str>) -> String {
    session_id
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .unwrap_or(DEFAULT_CHAT_SESSION_ID)
        .to_string()
}

pub(crate) fn open_sqlite_rw(path: &Path) -> Result<Connection, OperatorError> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|error| OperatorError::Io(error.to_string()))?;
    }
    Connection::open(path).map_err(|error| OperatorError::Sqlite(error.to_string()))
}

pub(crate) fn ensure_chat_tables(conn: &Connection) -> Result<(), OperatorError> {
    conn.execute_batch(
        r#"
        CREATE TABLE IF NOT EXISTS sessions (
          id TEXT PRIMARY KEY,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS operator_chat_messages (
          session_id TEXT NOT NULL,
          sequence INTEGER NOT NULL,
          role TEXT NOT NULL,
          content TEXT NOT NULL,
          display_content TEXT NOT NULL,
          tool_call_id TEXT,
          tool_name TEXT,
          tool_calls_json TEXT,
          provider TEXT,
          model TEXT,
          created_at TEXT NOT NULL,
          PRIMARY KEY(session_id, sequence)
        );

        CREATE INDEX IF NOT EXISTS idx_operator_chat_messages_session_sequence
          ON operator_chat_messages(session_id, sequence DESC);

        CREATE TABLE IF NOT EXISTS operator_turn_checkpoints (
          id TEXT PRIMARY KEY,
          session_id TEXT NOT NULL,
          status TEXT NOT NULL,
          pending_json TEXT NOT NULL,
          partial_text TEXT NOT NULL DEFAULT '',
          partial_truncated INTEGER NOT NULL DEFAULT 0,
          updated_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_operator_turn_checkpoints_session
          ON operator_turn_checkpoints(session_id, status, updated_at);
        CREATE UNIQUE INDEX IF NOT EXISTS idx_operator_turn_one_running_per_session
          ON operator_turn_checkpoints(session_id) WHERE status='running';
    "#,
    )
    .map_err(|error| OperatorError::Sqlite(error.to_string()))?;
    for (name, declaration) in [("partial_text", "TEXT NOT NULL DEFAULT ''"), ("partial_truncated", "INTEGER NOT NULL DEFAULT 0")] {
        let has_column = {
            let mut statement = conn.prepare("PRAGMA table_info(operator_turn_checkpoints)")
                .map_err(|error| OperatorError::Sqlite(error.to_string()))?;
            let columns = statement.query_map([], |row| row.get::<_, String>(1))
                .map_err(|error| OperatorError::Sqlite(error.to_string()))?
                .collect::<Result<Vec<_>, _>>().map_err(|error| OperatorError::Sqlite(error.to_string()))?;
            columns.iter().any(|column| column == name)
        };
        if !has_column {
            let sql = format!("ALTER TABLE operator_turn_checkpoints ADD COLUMN {name} {declaration}");
            if let Err(error) = conn.execute(&sql, []) {
                let present = conn.prepare("PRAGMA table_info(operator_turn_checkpoints)").and_then(|mut statement| {
                    let columns = statement.query_map([], |row| row.get::<_, String>(1))?.collect::<Result<Vec<_>, _>>()?;
                    Ok(columns.iter().any(|column| column == name))
                }).unwrap_or(false);
                if !present { return Err(OperatorError::Sqlite(error.to_string())); }
            }
        }
    }
    Ok(())
}

pub(crate) fn save_partial_turn_text(conn: &Connection, id: &str, text: &str, truncated: bool) -> Result<(), OperatorError> {
    conn.execute(
        "UPDATE operator_turn_checkpoints SET partial_text=?, partial_truncated=?, updated_at=? WHERE id=? AND status='running'",
        params![text, truncated, utc_now(), id],
    ).map_err(|error| OperatorError::Sqlite(error.to_string()))?;
    Ok(())
}

/// Stage an incomplete turn separately from the completed conversation.
/// The same database/access policy as the transcript applies. The cap is a
/// deliberate fail-closed boundary: silently dropping tool evidence would
/// make a later replay unsafe.
pub(crate) fn save_turn_checkpoint(
    conn: &Connection,
    id: &str,
    session_id: &str,
    status: &str,
    pending: &[MessageToPersist],
) -> Result<(), OperatorError> {
    let json = serde_json::to_string(pending).map_err(|error| OperatorError::Json(error.to_string()))?;
    if json.len() > 4 * 1024 * 1024 {
        return Err(OperatorError::Message("turn checkpoint exceeds 4 MiB; operator review required".into()));
    }
    conn.execute(
        "INSERT INTO operator_turn_checkpoints (id, session_id, status, pending_json, updated_at) VALUES (?1, ?2, ?3, ?4, ?5) \
         ON CONFLICT(id) DO UPDATE SET status=excluded.status, pending_json=excluded.pending_json, updated_at=excluded.updated_at",
        params![id, session_id, status, json, utc_now()],
    ).map_err(|error| OperatorError::Sqlite(error.to_string()))?;
    Ok(())
}

/// Publish a terminal tool outcome and the corresponding full checkpoint as
/// one SQLite transaction. External effects still cannot be made atomic with
/// SQLite: if the process dies before this commits, the operation must remain
/// started/unknown and be reconciled rather than replayed blindly.
pub(crate) fn save_tool_result_and_checkpoint(
    conn: &Connection,
    operation_id: &str,
    checkpoint_id: &str,
    session_id: &str,
    operation_status: &str,
    summary: &str,
    pending: &[MessageToPersist],
) -> Result<(), OperatorError> {
    if !matches!(operation_status, "completed" | "failed") {
        return Err(OperatorError::Message("invalid terminal tool status".into()));
    }
    let json = serde_json::to_string(pending).map_err(|error| OperatorError::Json(error.to_string()))?;
    if json.len() > 4 * 1024 * 1024 {
        return Err(OperatorError::Message("turn checkpoint exceeds 4 MiB; operator review required".into()));
    }
    let tx = conn.unchecked_transaction().map_err(|error| OperatorError::Sqlite(error.to_string()))?;
    let now = utc_now();
    let operations = tx.execute(
        "UPDATE operator_tool_operations SET status=?, result_summary=?, updated_at=? WHERE id=? AND turn_id=? AND session_id=? AND status='started'",
        params![operation_status, summary, now, operation_id, checkpoint_id, session_id],
    ).map_err(|error| OperatorError::Sqlite(error.to_string()))?;
    if operations != 1 {
        return Err(OperatorError::Message("tool operation is missing or no longer active".into()));
    }
    #[cfg(test)]
    if let Some(barrier) = std::env::var_os("MEMPHIS_TEST_TOOL_TX_BARRIER") {
        std::fs::write(barrier, b"ready").map_err(|error| OperatorError::Io(error.to_string()))?;
        loop { std::thread::park(); }
    }
    let checkpoints = tx.execute(
        "UPDATE operator_turn_checkpoints SET pending_json=?, updated_at=? WHERE id=? AND session_id=? AND status='running'",
        params![json, now, checkpoint_id, session_id],
    ).map_err(|error| OperatorError::Sqlite(error.to_string()))?;
    if checkpoints != 1 {
        return Err(OperatorError::Message("turn checkpoint is missing or no longer active".into()));
    }
    tx.commit().map_err(|error| OperatorError::Sqlite(error.to_string()))?;
    Ok(())
}

pub(crate) fn incomplete_turn_summary(conn: &Connection, session_id: &str, current_turn_id: &str) -> Result<String, OperatorError> {
    let mut statement = conn.prepare(
        "SELECT id, status FROM operator_turn_checkpoints WHERE session_id=? AND id<>? AND status IN ('running','interrupted') ORDER BY updated_at DESC LIMIT 3",
    ).map_err(|error| OperatorError::Sqlite(error.to_string()))?;
    let rows = statement.query_map(params![session_id, current_turn_id], |row| {
        Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
    }).map_err(|error| OperatorError::Sqlite(error.to_string()))?
      .collect::<Result<Vec<_>, _>>().map_err(|error| OperatorError::Sqlite(error.to_string()))?;
    if rows.is_empty() { return Ok(String::new()); }
    let mut entries = Vec::new();
    for (id, status) in &rows {
        entries.push(format!("- {id} [{status}]"));
        let mut operations = conn.prepare(
            "SELECT tool_name, status FROM operator_tool_operations WHERE session_id=? AND turn_id=? ORDER BY created_at ASC LIMIT 20",
        ).map_err(|error| OperatorError::Sqlite(error.to_string()))?;
        let operations = operations.query_map(params![session_id, id], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
        }).map_err(|error| OperatorError::Sqlite(error.to_string()))?
          .collect::<Result<Vec<_>, _>>().map_err(|error| OperatorError::Sqlite(error.to_string()))?;
        for (name, outcome) in operations {
            let safe_name: String = name.chars().filter(|ch| ch.is_ascii_alphanumeric() || *ch == '_').take(80).collect();
            entries.push(format!("  - {safe_name} [{outcome}]"));
        }
    }
    let entries = entries.join("\n");
    Ok(format!("Earlier turns have staged, incomplete progress (running may mean active or interrupted). Inspect their operations before repeating side effects.\n{entries}"))
}

/// Idle age after which a `running` checkpoint is treated as abandoned.
///
/// Matches the TypeScript `DEFAULT_STUCK_TURN_AGE_MS` bound used by the
/// stuck-turns metric: `updated_at` refreshes after every assistant step,
/// after every tool result and on partial-text saves, so two hours without
/// progress means the process that owned the turn is gone. A recent `running`
/// row still blocks a new turn in the same session (concurrency safety); a
/// stale one no longer does.
pub(crate) const STALE_RUNNING_TURN_AGE_MS: i64 = 2 * 60 * 60 * 1000;

/// What one automatic reconciliation pass did. Nothing is erased: operation
/// rows keep their `started`/`unknown` status and only receive `reviewed_at`,
/// and reconciled turns stay in `operator_turn_checkpoints`.
#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub(crate) struct AutoReconcileReport {
    pub stale_running: usize,
    pub reviewed_operations: usize,
    pub acknowledged_turns: usize,
}

fn ensure_recovery_audit_table(conn: &Connection) -> Result<(), OperatorError> {
    conn.execute_batch(
        "CREATE TABLE IF NOT EXISTS operator_turn_recovery_audit (\
         turn_id TEXT NOT NULL, action TEXT NOT NULL, actor TEXT NOT NULL, created_at TEXT NOT NULL)",
    )
    .map_err(|error| OperatorError::Sqlite(error.to_string()))
}

/// Demote `running` checkpoints whose last progress is older than
/// [`STALE_RUNNING_TURN_AGE_MS`] to `interrupted`. Returns how many changed.
///
/// `owner` restricts the pass to one session; `None` covers every session
/// (the CLI path). SQLite's `julianday` reads the stored RFC 3339 timestamps
/// regardless of their fractional-second width.
pub(crate) fn demote_stale_running_turns(
    conn: &Connection,
    owner: Option<&str>,
) -> Result<usize, OperatorError> {
    let cutoff =
        (Utc::now() - chrono::Duration::milliseconds(STALE_RUNNING_TURN_AGE_MS)).to_rfc3339();
    let changed = match owner {
        Some(session_id) => conn.execute(
            "UPDATE operator_turn_checkpoints SET status='interrupted', updated_at=? \
             WHERE session_id=? AND status='running' AND updated_at IS NOT NULL \
               AND julianday(updated_at) <= julianday(?)",
            params![utc_now(), session_id, cutoff],
        ),
        None => conn.execute(
            "UPDATE operator_turn_checkpoints SET status='interrupted', updated_at=? \
             WHERE status='running' AND updated_at IS NOT NULL \
               AND julianday(updated_at) <= julianday(?)",
            params![utc_now(), cutoff],
        ),
    }
    .map_err(|error| OperatorError::Sqlite(error.to_string()))?;
    Ok(changed)
}

/// Unsupervised recovery reconciliation for one session (or all sessions).
///
/// The native cockpit must not freeze until an operator types a passphrase
/// after a turn ended abnormally. In one transaction this:
///
/// 1. demotes stale `running` turns to `interrupted` (see
///    [`STALE_RUNNING_TURN_AGE_MS`]);
/// 2. stamps `reviewed_at` on every unreviewed `started`/`unknown` operation,
///    except operations still owned by a live (non-stale) running turn;
/// 3. acknowledges every `interrupted`/`blocked` turn that has no unreviewed
///    unsettled operation left, writing an `operator_turn_recovery_audit` row
///    with `actor='auto-reconcile'`.
///
/// The caller snapshots the unsettled operations *before* calling this and
/// injects them into the next turn's context, so the model knows a previous
/// side effect has no settled outcome and verifies state before repeating it.
/// Reconciliation records that the outcome is unknown; it does not claim the
/// effect happened or did not happen.
pub(crate) fn auto_reconcile_recovery(
    conn: &Connection,
    owner: Option<&str>,
) -> Result<AutoReconcileReport, OperatorError> {
    let now = utc_now();
    ensure_recovery_audit_table(conn)?;
    let tx = conn
        .unchecked_transaction()
        .map_err(|error| OperatorError::Sqlite(error.to_string()))?;
    let stale_running = demote_stale_running_turns(&tx, owner)?;

    // Operations of a live running turn are left untouched; everything else
    // that is still `started`/`unknown` gets reviewed.
    let reviewed_operations = match owner {
        Some(session_id) => tx.execute(
            "UPDATE operator_tool_operations SET reviewed_at=? \
             WHERE session_id=? AND reviewed_at IS NULL AND status IN ('started','unknown') \
               AND (turn_id IS NULL OR turn_id NOT IN \
                    (SELECT id FROM operator_turn_checkpoints WHERE status='running'))",
            params![now, session_id],
        ),
        None => tx.execute(
            "UPDATE operator_tool_operations SET reviewed_at=? \
             WHERE reviewed_at IS NULL AND status IN ('started','unknown') \
               AND (turn_id IS NULL OR turn_id NOT IN \
                    (SELECT id FROM operator_turn_checkpoints WHERE status='running'))",
            params![now],
        ),
    }
    .map_err(|error| OperatorError::Sqlite(error.to_string()))?;

    let turn_ids: Vec<String> = match owner {
        Some(session_id) => {
            let mut statement = tx
                .prepare(
                    "SELECT c.id FROM operator_turn_checkpoints c \
                     WHERE c.session_id=? AND c.status IN ('interrupted','blocked') \
                       AND NOT EXISTS (SELECT 1 FROM operator_tool_operations o \
                                       WHERE o.turn_id=c.id AND o.reviewed_at IS NULL \
                                         AND o.status IN ('started','unknown'))",
                )
                .map_err(|error| OperatorError::Sqlite(error.to_string()))?;
            statement
                .query_map(params![session_id], |row| row.get::<_, String>(0))
                .and_then(|rows| rows.collect::<Result<Vec<_>, _>>())
                .map_err(|error| OperatorError::Sqlite(error.to_string()))?
        }
        None => {
            let mut statement = tx
                .prepare(
                    "SELECT c.id FROM operator_turn_checkpoints c \
                     WHERE c.status IN ('interrupted','blocked') \
                       AND NOT EXISTS (SELECT 1 FROM operator_tool_operations o \
                                       WHERE o.turn_id=c.id AND o.reviewed_at IS NULL \
                                         AND o.status IN ('started','unknown'))",
                )
                .map_err(|error| OperatorError::Sqlite(error.to_string()))?;
            statement
                .query_map([], |row| row.get::<_, String>(0))
                .and_then(|rows| rows.collect::<Result<Vec<_>, _>>())
                .map_err(|error| OperatorError::Sqlite(error.to_string()))?
        }
    };

    let mut acknowledged_turns = 0usize;
    for id in &turn_ids {
        let changed = tx
            .execute(
                "UPDATE operator_turn_checkpoints SET status='acknowledged', updated_at=? \
                 WHERE id=? AND status IN ('interrupted','blocked')",
                params![now, id],
            )
            .map_err(|error| OperatorError::Sqlite(error.to_string()))?;
        if changed == 1 {
            acknowledged_turns += 1;
            tx.execute(
                "INSERT INTO operator_turn_recovery_audit (turn_id, action, actor, created_at) \
                 VALUES (?, 'auto-reconcile', 'auto-reconcile', ?)",
                params![id, now],
            )
            .map_err(|error| OperatorError::Sqlite(error.to_string()))?;
        }
    }
    tx.commit()
        .map_err(|error| OperatorError::Sqlite(error.to_string()))?;
    Ok(AutoReconcileReport {
        stale_running,
        reviewed_operations,
        acknowledged_turns,
    })
}

pub(crate) fn load_chat_rows(
    conn: &Connection,
    session_id: &str,
    limit: usize,
) -> Result<Vec<StoredChatMessage>, OperatorError> {
    let mut stmt = conn
        .prepare(
            r#"
            SELECT sequence, role, content, display_content, tool_call_id, tool_name, tool_calls_json, created_at, provider, model
            FROM operator_chat_messages
            WHERE session_id = ?
            ORDER BY sequence DESC
            LIMIT ?
            "#,
        )
        .map_err(|error| OperatorError::Sqlite(error.to_string()))?;
    let rows = stmt
        .query_map(params![session_id, limit as i64], |row| {
            Ok(StoredChatMessage {
                sequence: row.get(0)?,
                role: row.get(1)?,
                content: row.get(2)?,
                display_content: row.get(3)?,
                tool_call_id: row.get(4)?,
                tool_name: row.get(5)?,
                tool_calls_json: row.get(6)?,
                created_at: row.get(7)?,
                provider: row.get(8)?,
                model: row.get(9)?,
            })
        })
        .map_err(|error| OperatorError::Sqlite(error.to_string()))?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|error| OperatorError::Sqlite(error.to_string()))?;
    let mut rows = rows;
    rows.sort_by_key(|row| row.sequence);
    Ok(drop_orphaned_tool_rows(rows))
}

/// Remove `role='tool'` rows whose `tool_call_id` has no matching assistant
/// `tool_calls_json` entry *in the same window*.
///
/// When the `LIMIT 40` truncation in `load_chat_rows` severs an assistant-
/// with-tool_calls row from its paired tool-result row (the assistant is
/// older than the cutoff, the tool-result is newer), the tool row becomes an
/// orphan. Sending that orphan to an OpenAI-compatible provider (MiniMax,
/// DeepSeek, GLM) produces a 400 with `tool result's tool id(...) not found`
/// — the API refuses a tool role without a preceding assistant that declared
/// that call id. Drop orphans before they reach the provider serializer.
pub(crate) fn drop_orphaned_tool_rows(rows: Vec<StoredChatMessage>) -> Vec<StoredChatMessage> {
    use std::collections::HashSet;

    let mut known_call_ids: HashSet<String> = HashSet::new();
    for row in &rows {
        if row.role != "assistant" {
            continue;
        }
        let Some(json) = row.tool_calls_json.as_deref() else {
            continue;
        };
        let Ok(calls) = serde_json::from_str::<Vec<ChatToolCall>>(json) else {
            continue;
        };
        for call in calls {
            known_call_ids.insert(call.id);
        }
    }

    rows.into_iter()
        .filter(|row| {
            if row.role != "tool" {
                return true;
            }
            match row.tool_call_id.as_deref() {
                Some(id) => known_call_ids.contains(id),
                None => false,
            }
        })
        .collect()
}

pub(crate) fn persist_chat_messages(
    conn: &Connection,
    session_id: &str,
    messages: &[MessageToPersist],
) -> Result<(), OperatorError> {
    persist_chat_messages_and_complete(conn, session_id, messages, None)
}

pub(crate) fn persist_chat_messages_and_complete(
    conn: &Connection,
    session_id: &str,
    messages: &[MessageToPersist],
    checkpoint_id: Option<&str>,
) -> Result<(), OperatorError> {
    if messages.is_empty() {
        return Ok(());
    }
    let tx = conn
        .unchecked_transaction()
        .map_err(|error| OperatorError::Sqlite(error.to_string()))?;
    let now = Utc::now().to_rfc3339();
    let created_at = tx
        .query_row(
            "SELECT created_at FROM sessions WHERE id = ?",
            params![session_id],
            |row| row.get::<_, String>(0),
        )
        .optional()
        .map_err(|error| OperatorError::Sqlite(error.to_string()))?;
    match created_at {
        Some(existing) => {
            tx.execute(
                "UPDATE sessions SET updated_at = ? WHERE id = ?",
                params![now, session_id],
            )
            .map_err(|error| OperatorError::Sqlite(error.to_string()))?;
            let _ = existing;
        }
        None => {
            tx.execute(
                "INSERT INTO sessions (id, created_at, updated_at) VALUES (?, ?, ?)",
                params![session_id, now, now],
            )
            .map_err(|error| OperatorError::Sqlite(error.to_string()))?;
        }
    }

    let mut sequence = tx
        .query_row(
            "SELECT COALESCE(MAX(sequence), 0) FROM operator_chat_messages WHERE session_id = ?",
            params![session_id],
            |row| row.get::<_, i64>(0),
        )
        .map_err(|error| OperatorError::Sqlite(error.to_string()))?;

    for message in messages {
        sequence += 1;
        tx.execute(
            r#"
            INSERT INTO operator_chat_messages (
              session_id, sequence, role, content, display_content, tool_call_id, tool_name, tool_calls_json, provider, model, created_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            "#,
            params![
                session_id,
                sequence,
                message.role,
                message.content,
                message.display_content,
                message.tool_call_id,
                message.tool_name,
                message.tool_calls_json,
                message.provider,
                message.model,
                Utc::now().to_rfc3339(),
            ],
        )
        .map_err(|error| OperatorError::Sqlite(error.to_string()))?;
    }

    if let Some(id) = checkpoint_id {
        tx.execute("UPDATE operator_turn_checkpoints SET status='completed', pending_json='[]', partial_text='', partial_truncated=0, updated_at=? WHERE id=? AND session_id=?",
            params![Utc::now().to_rfc3339(), id, session_id])
            .map_err(|error| OperatorError::Sqlite(error.to_string()))?;
    }
    tx.commit()
        .map_err(|error| OperatorError::Sqlite(error.to_string()))
}

pub(crate) fn transcript_from_row(row: StoredChatMessage) -> ChatTranscriptEntry {
    ChatTranscriptEntry {
        role: row.role,
        content: row.display_content,
        created_at: row.created_at,
        tool_name: row.tool_name,
        provider: row.provider,
        model: row.model,
    }
}

pub(crate) fn row_to_chat_message(row: &StoredChatMessage) -> Option<ChatMessage> {
    match row.role.as_str() {
        "user" => Some(ChatMessage::User {
            content: row.content.clone(),
        }),
        "assistant" => Some(ChatMessage::Assistant {
            content: row.content.clone(),
            tool_calls: row
                .tool_calls_json
                .as_deref()
                .and_then(|raw| serde_json::from_str::<Vec<ChatToolCall>>(raw).ok())
                .unwrap_or_default(),
            // Hidden provider reasoning is intentionally not persisted.
            reasoning_content: None,
        }),
        "tool" => Some(ChatMessage::Tool {
            tool_call_id: row
                .tool_call_id
                .clone()
                .unwrap_or_else(|| "tool-call".to_string()),
            content: row.content.clone(),
        }),
        _ => None,
    }
}

#[cfg(test)]
mod checkpoint_tests {
    use super::*;
    use crate::chat_operations::{ensure_operation_tables, record_operation_started_for_turn};

    fn tool_result() -> MessageToPersist {
        MessageToPersist {
            role: "tool", content: "fixture result".into(), display_content: "ok".into(),
            tool_call_id: Some("call".into()), tool_name: Some("memphis_exec".into()),
            tool_calls_json: None, provider: None, model: None,
        }
    }

    #[test]
    fn tool_outcome_and_checkpoint_commit_or_rollback_together() {
        let conn = Connection::open_in_memory().unwrap();
        ensure_chat_tables(&conn).unwrap();
        ensure_operation_tables(&conn).unwrap();
        save_turn_checkpoint(&conn, "turn", "session", "running", &[]).unwrap();
        let id = record_operation_started_for_turn(&conn, "session", "call", "memphis_exec", "{}", Some("turn")).unwrap();
        conn.execute_batch("CREATE TRIGGER reject_tool_checkpoint BEFORE UPDATE OF pending_json ON operator_turn_checkpoints BEGIN SELECT RAISE(ABORT, 'fixture failure'); END;").unwrap();
        assert!(save_tool_result_and_checkpoint(&conn, &id, "turn", "session", "completed", "ok", &[tool_result()]).is_err());
        let status: String = conn.query_row("SELECT status FROM operator_tool_operations WHERE id=?", [&id], |row| row.get(0)).unwrap();
        let pending: String = conn.query_row("SELECT pending_json FROM operator_turn_checkpoints WHERE id='turn'", [], |row| row.get(0)).unwrap();
        assert_eq!(status, "started");
        assert_eq!(pending, "[]");
        conn.execute_batch("DROP TRIGGER reject_tool_checkpoint;").unwrap();
        save_tool_result_and_checkpoint(&conn, &id, "turn", "session", "completed", "ok", &[tool_result()]).unwrap();
        let (status, pending): (String, String) = conn.query_row(
            "SELECT o.status, c.pending_json FROM operator_tool_operations o JOIN operator_turn_checkpoints c ON c.id=o.turn_id WHERE o.id=?",
            [&id], |row| Ok((row.get(0)?, row.get(1)?)),
        ).unwrap();
        assert_eq!(status, "completed");
        assert!(pending.contains("fixture result"));
        assert!(save_tool_result_and_checkpoint(&conn, &id, "turn", "session", "completed", "again", &[tool_result()]).is_err());
    }

    #[test]
    fn killed_transaction_retains_started_operation_without_partial_checkpoint() {
        use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
        const CHILD: &str = "MEMPHIS_TEST_TOOL_TX_CHILD";
        if let Ok(path) = std::env::var(CHILD) {
            let conn = Connection::open(path).unwrap();
            let id = std::env::var("MEMPHIS_TEST_TOOL_TX_OPERATION").unwrap();
            let _ = save_tool_result_and_checkpoint(&conn, &id, "turn", "session", "completed", "ok", &[tool_result()]);
            panic!("transaction barrier unexpectedly returned");
        }
        let unique = SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos();
        let dir = std::env::temp_dir().join(format!("memphis-tool-tx-kill-{unique}"));
        std::fs::create_dir_all(&dir).unwrap();
        let db_path = dir.join("fixture.db");
        let barrier = dir.join("barrier");
        let conn = Connection::open(&db_path).unwrap();
        ensure_chat_tables(&conn).unwrap();
        ensure_operation_tables(&conn).unwrap();
        save_turn_checkpoint(&conn, "turn", "session", "running", &[]).unwrap();
        let id = record_operation_started_for_turn(&conn, "session", "call", "memphis_exec", "{}", Some("turn")).unwrap();
        drop(conn);
        let mut child = std::process::Command::new(std::env::current_exe().unwrap())
            .args(["--exact", "chat_session::checkpoint_tests::killed_transaction_retains_started_operation_without_partial_checkpoint"])
            .env(CHILD, &db_path)
            .env("MEMPHIS_TEST_TOOL_TX_OPERATION", &id)
            .env("MEMPHIS_TEST_TOOL_TX_BARRIER", &barrier)
            .spawn().unwrap();
        let deadline = Instant::now() + Duration::from_secs(10);
        while !barrier.exists() && Instant::now() < deadline {
            if child.try_wait().unwrap().is_some() { break; }
            std::thread::sleep(Duration::from_millis(10));
        }
        let reached = barrier.exists();
        let _ = child.kill();
        let _ = child.wait();
        assert!(reached, "child failed to reach the transaction barrier");
        let conn = Connection::open(&db_path).unwrap();
        let status: String = conn.query_row("SELECT status FROM operator_tool_operations WHERE id=?", [&id], |row| row.get(0)).unwrap();
        let pending: String = conn.query_row("SELECT pending_json FROM operator_turn_checkpoints WHERE id='turn'", [], |row| row.get(0)).unwrap();
        assert_eq!(status, "started");
        assert_eq!(pending, "[]");
    }

    #[test]
    fn guard_marks_early_failure_interrupted_and_excludes_current_turn() {
        let conn = Connection::open_in_memory().unwrap();
        ensure_chat_tables(&conn).unwrap();
        ensure_operation_tables(&conn).unwrap();
        save_turn_checkpoint(&conn, "first", "session", "running", &[]).unwrap();
        {
            let _guard = RunningCheckpointGuard::new(&conn, "first");
            assert!(incomplete_turn_summary(&conn, "session", "first").unwrap().is_empty());
            assert!(save_turn_checkpoint(&conn, "second", "session", "running", &[]).is_err());
        }
        save_turn_checkpoint(&conn, "second", "session", "running", &[]).unwrap();
        let summary = incomplete_turn_summary(&conn, "session", "second").unwrap();
        assert!(summary.contains("first [interrupted]"));
        assert!(!summary.contains("second"));
        save_turn_checkpoint(&conn, "second", "session", "completed", &[]).unwrap();
        { let _guard = RunningCheckpointGuard::new(&conn, "second"); }
        let status: String = conn.query_row(
            "SELECT status FROM operator_turn_checkpoints WHERE id='second'", [], |row| row.get(0),
        ).unwrap();
        assert_eq!(status, "completed");
    }
}
