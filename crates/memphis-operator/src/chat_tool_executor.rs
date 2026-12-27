//! Execution of native operator tools.
//!
//! Each arm returns a pair: a short human-readable display string for the
//! TUI transcript, and the full payload wrapped for the model. The
//! dispatcher is the only place that decides which tools exist, and
//! `scripts/sync-native-tiers.mts` cross-checks the advertised catalog
//! against the executable arms so a new tool cannot be added to one side
//! only.
//!
//! Tier gating happens before dispatch: a tool above the surface's
//! ceiling is refused with the remedy, never silently downgraded.

use std::fs;
use std::io::Read as _;
use std::sync::atomic::{AtomicBool, Ordering};

use chrono::Utc;
use serde_json::{json, Value};

use crate::brave_search::{search as run_brave_search, BraveSearchInput};
use crate::chat_basal::{
    basal_threshold_from_service, classify_reply_to_json, read_basal_json, BASAL_DEFAULT_URL,
    BASAL_TIMEOUT_SECS,
};
use crate::chat_guards::{
    build_wrapped_segment, emit_runtime_security_event, scan_code_change_content, sha256_hex,
};
use crate::chat_memory::{
    append_case_entry, append_generic_block, read_chain_blocks, recall_result_with_sources,
    run_native_journal, run_soul_read, run_soul_write, search_result_to_json, validate_chain_name,
    value_string_array, value_usize,
};
use crate::chat_tool_catalog::tool_tier;
use crate::code_read::{
    assert_not_blocked as assert_code_read_path_not_blocked,
    assert_not_write_blocked as assert_code_read_path_not_write_blocked,
    assert_within_read_roots as assert_code_read_within_read_roots,
    assert_write_contained as assert_code_read_write_contained,
    resolve_path as resolve_code_read_path, split_lines as split_code_read_lines,
    CODE_READ_MAX_CONTENT_CHARS,
};
use crate::code_read_range::resolve_code_read_range;
use crate::ssrf_guard::{allow_private_network_in, assert_url_safe_with, resolve_redirect};
use memphis_case_index::CaseIndex;
use memphis_core::case_entry::{CaseEntry, CaseQuery};

use crate::provider::ChatToolCall;
use crate::OperatorError;
use crate::OperatorRuntime;

/// Execute one native tool call and record it in the local span sink.
///
/// The telemetry wrapper lives HERE, next to the dispatcher, for the same
/// reason the TypeScript agent loop wraps `toolExecutor.execute(...)`:
/// the span has to describe the whole tool call, and the only place that
/// knows the outcome and the duration is the function that ran the tool.
/// Measured on this host (2026-10-29): `tool.call` spans stopped on
/// 2026-10-26, the day the operator moved to the Rust TUI — the native
/// surface executes tools itself, so every native call was invisible to
/// the SLO evaluator.

/// The hard ceiling on a fetched body, in bytes.
///
/// Also the default. The ceiling cannot be raised: the tool schema
/// advertises it, and a cap above it would break that promise.
const WEB_FETCH_MAX_BYTES: usize = 32_000;

/// How many redirects a fetch may follow, each one checked.
const WEB_FETCH_MAX_REDIRECTS: usize = 5;

/// The fetch timeout, in milliseconds.
///
/// The TypeScript surface reads `MEMPHIS_WEB_FETCH_TIMEOUT_MS` (default
/// one minute). The native arm had a hardcoded ten seconds, so the
/// same URL was answered on one surface and timed out on the other.
fn web_fetch_timeout_ms() -> u64 {
    std::env::var("MEMPHIS_WEB_FETCH_TIMEOUT_MS")
        .ok()
        .and_then(|value| value.trim().parse::<u64>().ok())
        .map(|value| value.clamp(1_000, 600_000))
        .unwrap_or(60_000)
}

/// Cut a body to a number of bytes without splitting a character.
///
/// The cut moves back to the start of the character it would have
/// split, so the result is always valid UTF-8.
pub(crate) fn cut_on_char_boundary(body: &[u8], max_bytes: usize) -> String {
    let decoded = String::from_utf8_lossy(body);
    if decoded.len() <= max_bytes { return decoded.into_owned(); }
    let mut end = max_bytes;
    while end > 0 && !decoded.is_char_boundary(end) {
        end -= 1;
    }
    decoded[..end].to_owned()
}

/// Match the structured failure classifier used by the Node surface. A
/// nonzero exit without diagnostics may mean "no match", so it is
/// inconclusive rather than a fabricated success or failure.
pub(crate) fn native_tool_result_shape(payload: &str) -> &'static str {
    let Some((_, body)) = payload.split_once('\n') else { return "unknown" };
    let Some((body, _)) = body.rsplit_once("\n</tool_output>") else { return "unknown" };
    let Ok(value) = serde_json::from_str::<Value>(body) else { return "unknown" };
    let Some(object) = value.as_object() else { return "unknown" };
    let error = object.get("error").and_then(Value::as_str).is_some_and(|s| !s.trim().is_empty());
    if error || object.get("success") == Some(&Value::Bool(false)) || object.get("ok") == Some(&Value::Bool(false))
        || object.get("blocked") == Some(&Value::Bool(true)) || object.get("status").and_then(Value::as_str) == Some("error") {
        return "error";
    }
    if let Some(code) = object.get("exitCode").and_then(Value::as_i64) {
        if code != 0 {
            let stderr = object.get("stderr").and_then(Value::as_str).is_some_and(|s| !s.trim().is_empty());
            return if stderr || matches!(code, 124 | 126 | 127 | 129..=192) { "error" } else { "inconclusive" };
        }
    }
    "success"
}

pub(crate) fn native_tool_result_failed(_name: &str, payload: &str) -> bool {
    matches!(native_tool_result_shape(payload), "error" | "inconclusive" | "unknown")
}

struct BoundedExecOutput {
    exit_code: i32,
    stdout: Vec<u8>,
    stderr: Vec<u8>,
    truncated: bool,
}

fn run_bounded_exec(
    command: &str,
    timeout_ms: u64,
    cancel_flag: Option<&AtomicBool>,
) -> Result<BoundedExecOutput, OperatorError> {
    let mut process = std::process::Command::new("sh");
    process.arg("-c").arg(command);
    run_bounded_process(process, timeout_ms, cancel_flag)
}

fn run_bounded_process(
    mut process: std::process::Command,
    timeout_ms: u64,
    cancel_flag: Option<&AtomicBool>,
) -> Result<BoundedExecOutput, OperatorError> {
    use std::process::Stdio;
    use std::sync::mpsc;
    use std::time::{Duration, Instant};

    fn drain(mut input: impl std::io::Read) -> std::io::Result<(Vec<u8>, bool)> {
        let mut captured = Vec::new();
        let mut truncated = false;
        let mut chunk = [0_u8; 8192];
        loop {
            let count = input.read(&mut chunk)?;
            if count == 0 { break; }
            let room = 32_001_usize.saturating_sub(captured.len());
            captured.extend_from_slice(&chunk[..count.min(room)]);
            if count > room || captured.len() > 32_000 { truncated = true; }
        }
        Ok((captured, truncated))
    }

    fn stop(child: &mut std::process::Child) {
        #[cfg(unix)]
        unsafe {
            // The child was placed in its own process group before exec.
            let _ = libc::kill(-(child.id() as i32), libc::SIGKILL);
        }
        let _ = child.kill();
        let _ = child.wait();
    }

    process.stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped());
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        process.process_group(0);
    }
    let mut child = process.spawn().map_err(|error| OperatorError::Message(format!("exec failed to start: {error}")))?;
    let (stdout, stderr) = match (child.stdout.take(), child.stderr.take()) {
        (Some(stdout), Some(stderr)) => (stdout, stderr),
        _ => {
            stop(&mut child);
            return Err(OperatorError::ToolOutcomeUnknown("output pipes unavailable".into()));
        }
    };
    let (send, receive) = mpsc::channel();
    let send_stdout = send.clone();
    std::thread::spawn(move || { let _ = send_stdout.send((0_u8, drain(stdout))); });
    std::thread::spawn(move || { let _ = send.send((1_u8, drain(stderr))); });
    let deadline = Instant::now() + Duration::from_millis(timeout_ms);
    let status = loop {
        if cancel_flag.is_some_and(|flag| flag.load(Ordering::Relaxed)) {
            stop(&mut child);
            return Err(OperatorError::ToolOutcomeUnknown("execution cancelled; side effects may have occurred".into()));
        }
        if Instant::now() >= deadline {
            stop(&mut child);
            return Err(OperatorError::ToolOutcomeUnknown("execution timed out; side effects may have occurred".into()));
        }
        match child.try_wait() {
            Ok(Some(status)) => break status,
            Ok(None) => std::thread::sleep(Duration::from_millis(20)),
            Err(_) => {
                stop(&mut child);
                return Err(OperatorError::ToolOutcomeUnknown("could not determine process status".into()));
            }
        }
    };
    let mut results: [Option<(Vec<u8>, bool)>; 2] = [None, None];
    let drain_deadline = Instant::now() + Duration::from_secs(2);
    for _ in 0..2 {
        let remaining = drain_deadline.saturating_duration_since(Instant::now());
        match receive.recv_timeout(remaining) {
            Ok((index, Ok(result))) => results[index as usize] = Some(result),
            _ => {
                stop(&mut child);
                return Err(OperatorError::ToolOutcomeUnknown("output pipes did not close cleanly; side effects may have occurred".into()));
            }
        }
    }
    let (stdout, stdout_truncated) = results[0].take().ok_or_else(|| OperatorError::ToolOutcomeUnknown("missing stdout result".into()))?;
    let (stderr, stderr_truncated) = results[1].take().ok_or_else(|| OperatorError::ToolOutcomeUnknown("missing stderr result".into()))?;
    Ok(BoundedExecOutput {
        exit_code: status.code().unwrap_or(1), stdout, stderr,
        truncated: stdout_truncated || stderr_truncated,
    })
}

pub(crate) fn execute_native_tool(
    runtime: &OperatorRuntime,
    call: &ChatToolCall,
    max_tier: u8,
) -> Result<(String, String), OperatorError> {
    execute_native_tool_for_turn(runtime, call, max_tier, None, None)
}

pub(crate) fn execute_native_tool_for_turn(
    runtime: &OperatorRuntime,
    call: &ChatToolCall,
    max_tier: u8,
    turn_id: Option<&str>,
    cancel_flag: Option<&AtomicBool>,
) -> Result<(String, String), OperatorError> {
    let started = std::time::Instant::now();
    let result = execute_native_tool_inner(runtime, call, max_tier, cancel_flag);
    let shape = match &result {
        Ok((_, payload)) => native_tool_result_shape(payload),
        Err(OperatorError::ToolOutcomeUnknown(_)) => "unknown",
        Err(_) => "error",
    };
    crate::telemetry::record_tool_call_for_turn(
        runtime.config(),
        call.name.as_str(),
        call.id.as_str(),
        started.elapsed().as_millis() as u64,
        result.is_err() || shape == "error",
        if result.is_err() { Some("tool execution failed") } else { None },
        turn_id,
        Some(shape),
    );
    result
}

#[derive(Debug, PartialEq, Eq)]
enum NativeExplicitPolicy {
    Policy(String),
    NoRow,
    MissingStore,
    Unavailable,
}

fn explicit_native_tool_policy(runtime: &OperatorRuntime, tool_name: &str) -> NativeExplicitPolicy {
    let path = std::path::Path::new(&runtime.config.database_path);
    match std::fs::symlink_metadata(path) {
        Ok(metadata) if metadata.is_file() => {}
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return NativeExplicitPolicy::MissingStore,
        _ => return NativeExplicitPolicy::Unavailable,
    }
    let conn = match rusqlite::Connection::open_with_flags(
        path,
        rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY | rusqlite::OpenFlags::SQLITE_OPEN_NO_MUTEX,
    ) {
        Ok(conn) => conn,
        Err(_) => return NativeExplicitPolicy::Unavailable,
    };
    if conn.busy_timeout(std::time::Duration::from_millis(2000)).is_err() {
        return NativeExplicitPolicy::Unavailable;
    }
    match conn.query_row("SELECT type FROM sqlite_master WHERE name='tool_permissions'", [], |row| row.get::<_, String>(0)) {
        Ok(kind) if kind == "table" => {}
        Err(rusqlite::Error::QueryReturnedNoRows) => return NativeExplicitPolicy::MissingStore,
        _ => return NativeExplicitPolicy::Unavailable,
    }
    // A malformed store with duplicate rows must not turn a denial into an
    // arbitrary first-row allow. No record in an intact table is a valid
    // absence of an explicit override, not unconditional permission.
    let result = (|| -> Result<NativeExplicitPolicy, rusqlite::Error> {
        let mut statement = conn.prepare("SELECT policy FROM tool_permissions WHERE tool_name=?1 LIMIT 2")?;
        let mut rows = statement.query(rusqlite::params![tool_name])?;
        let Some(row) = rows.next()? else { return Ok(NativeExplicitPolicy::NoRow); };
        let policy = row.get::<_, String>(0)?;
        if rows.next()?.is_some() { return Ok(NativeExplicitPolicy::Unavailable); }
        Ok(NativeExplicitPolicy::Policy(policy))
    })();
    result.unwrap_or(NativeExplicitPolicy::Unavailable)
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum NativeMode { Full, Quiet, Balanced, Paranoid }

impl NativeMode {
    fn parse(value: &str) -> Option<Self> {
        match value {
            "full" => Some(Self::Full), "quiet" => Some(Self::Quiet),
            "balanced" => Some(Self::Balanced), "paranoid" => Some(Self::Paranoid),
            _ => None,
        }
    }
    fn allows(self, tier: u8) -> bool {
        match self { Self::Full => true, Self::Quiet => tier <= 1,
            Self::Balanced => tier == 0, Self::Paranoid => false }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum NativeManifestPolicy {
    Allow,
    Approval(&'static str),
    Invalid,
}

/// Mirror the persisted v1 soul-manifest envelope accepted by the gateway.
/// This reads no verifier values into the decision or diagnostics. Unknown
/// versions and malformed authorization state must not manufacture grants.
fn valid_policy_manifest(value: &Value) -> bool {
    let nonempty = |value: &Value, key: &str| value.get(key).and_then(Value::as_str).is_some_and(|text| !text.trim().is_empty());
    if value.get("schemaVersion").and_then(Value::as_u64) != Some(1) || !nonempty(value, "generatedAt") { return false; }
    let Some(identity) = value.get("identity") else { return false; };
    if !["agentName", "ownerName", "runtimeMode", "createdAt"].iter().all(|key| nonempty(identity, key))
        || identity.get("did").is_some_and(|v| !v.is_string()) { return false; }
    let Some(capabilities) = value.get("capabilities") else { return false; };
    if !["tools", "chains", "channels", "providers"].iter().all(|key| capabilities.get(*key).and_then(Value::as_array).is_some_and(|items| items.iter().all(Value::is_string)))
        || !capabilities.get("rustBridge").is_some_and(Value::is_boolean) { return false; }
    let Some(boundaries) = value.get("boundaries") else { return false; };
    if !["tier0", "tier1", "tier2"].iter().all(|key| boundaries.get(*key).is_some_and(|tier| nonempty(tier, "auth") && nonempty(tier, "scope"))) { return false; }
    let Some(evolution) = value.get("evolution") else { return false; };
    if !["autoApproveReflections", "requirePassphraseForTier2", "snapshotBeforeEvolution"].iter().all(|key| evolution.get(*key).is_some_and(Value::is_boolean))
        || evolution.get("passphraseHash").is_some_and(|v| !v.is_string())
        || evolution.get("tier2AuthMode").is_some_and(|v| !v.as_str().is_some_and(|s| matches!(s,"operator" | "separate"))) { return false; }
    if value.get("cognitiveMode").is_some_and(|v| !v.as_str().is_some_and(|s| matches!(s,"A" | "B" | "C" | "D" | "E")))
        || value.get("cognitiveModeUpdatedAt").is_some_and(|v| !v.is_string()) { return false; }
    true
}

fn native_manifest_policy(manifest: &Value, mode_override: Option<&str>, tool_name: &str, tier: u8) -> NativeManifestPolicy {
    if !valid_policy_manifest(manifest) { return NativeManifestPolicy::Invalid; }
    let persisted_mode = match manifest.get("mode") {
        None => NativeMode::Balanced,
        Some(value) => match value.as_str().and_then(NativeMode::parse) { Some(mode) => mode, None => return NativeManifestPolicy::Invalid },
    };
    // Like the gateway, invalid transient overrides do not replace a valid
    // persisted mode. Missing/invalid manifests are handled separately.
    let mode = mode_override.and_then(NativeMode::parse).unwrap_or(persisted_mode);
    let rules = match manifest.get("trustRules") {
        None => &[][..],
        Some(value) => match value.as_array() { Some(rules) => rules.as_slice(), None => return NativeManifestPolicy::Invalid },
    };
    // Validate the entire authorization list before selecting its first
    // matching exact or wildcard rule (same first-match order as TS).
    if rules.iter().any(|rule| !rule.get("tool").and_then(Value::as_str).is_some_and(|name| !name.is_empty())
        || !rule.get("autoApprove").is_some_and(Value::is_boolean)
        || !rule.get("addedAt").and_then(Value::as_str).is_some_and(|text| !text.is_empty())
        || rule.get("condition").is_some_and(|condition| !condition.is_object())) {
        return NativeManifestPolicy::Invalid;
    }
    if let Some(rule) = rules.iter().find(|rule| rule["tool"] == tool_name || rule["tool"] == "*") {
        if rule["autoApprove"] != true { return NativeManifestPolicy::Approval("persisted trust rule requires approval"); }
        // The TS resolver currently ignores condition contents. Native has
        // no authoritative evaluator for scopes/conditions, so a nonempty
        // conditional auto-approve rule cannot safely grant permission.
        if rule.get("condition").and_then(Value::as_object).is_some_and(|fields| !fields.is_empty()) {
            return NativeManifestPolicy::Approval("conditional trust rule is not evaluated natively");
        }
        return NativeManifestPolicy::Allow;
    }
    if mode.allows(tier) { NativeManifestPolicy::Allow }
    else { NativeManifestPolicy::Approval("persisted autonomy mode requires approval") }
}

/// Use only the persisted operator policy, not `ensure_soul_manifest`, whose
/// generated first-run description includes default auto-approve rules.
fn load_native_manifest_policy(runtime: &OperatorRuntime, tool_name: &str, tier: u8) -> NativeManifestPolicy {
    use std::io::Read;
    let path = runtime.config.data_dir.join("config").join("soul-manifest.json");
    let mut options = std::fs::OpenOptions::new();
    options.read(true);
    #[cfg(unix)] { use std::os::unix::fs::OpenOptionsExt; options.custom_flags(libc::O_NOFOLLOW); }
    let file = match options.open(path) {
        Ok(file) => file,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            // Genuine fresh/missing manifest: use the same balanced, empty
            // trust defaults as TS defaultManifest, never generated grants.
            return if NativeMode::Balanced.allows(tier) { NativeManifestPolicy::Allow }
                else { NativeManifestPolicy::Approval("no persisted manifest; balanced default requires approval") };
        }
        Err(_) => return NativeManifestPolicy::Invalid,
    };
    const MAX_POLICY_BYTES: u64 = 1_048_576;
    if !file.metadata().is_ok_and(|metadata| metadata.is_file() && metadata.len() <= MAX_POLICY_BYTES) { return NativeManifestPolicy::Invalid; }
    let mut bytes = Vec::new();
    if file.take(MAX_POLICY_BYTES + 1).read_to_end(&mut bytes).is_err() || bytes.len() as u64 > MAX_POLICY_BYTES { return NativeManifestPolicy::Invalid; }
    let Ok(value) = serde_json::from_slice::<Value>(&bytes) else { return NativeManifestPolicy::Invalid; };
    native_manifest_policy(&value, runtime.config.env("MEMPHIS_AUTONOMY_MODE"), tool_name, tier)
}

#[allow(clippy::too_many_arguments)]
fn native_tool_denied(
    message: String,
    gate: &str,
    tool: &str,
    required_tier: Option<u8>,
    max_tier: Option<u8>,
    remedy_kind: &str,
    remedy_hint: String,
) -> OperatorError {
    OperatorError::ToolDenied {
        message,
        gate: gate.to_string(),
        tool: tool.to_string(),
        surface: "native".to_string(),
        required_tier,
        max_tier,
        remedy_kind: remedy_kind.to_string(),
        remedy_hint,
    }
}

fn execute_native_tool_inner(
    runtime: &OperatorRuntime,
    call: &ChatToolCall,
    max_tier: u8,
    cancel_flag: Option<&AtomicBool>,
) -> Result<(String, String), OperatorError> {
    let tier = tool_tier(call.name.as_str());
    if tier == u8::MAX {
        return Err(native_tool_denied(
            format!("unsupported native rust chat tool: {}", call.name),
            "unknown_tool",
            call.name.as_str(),
            None,
            Some(max_tier),
            "none",
            "No manifest entry or executor declares this tool; verify the name against the tool manifest instead of retrying.".to_string(),
        ));
    }
    if tier > max_tier {
        return Err(native_tool_denied(
            format!(
                "tool '{}' requires tier {} but current surface allows max tier {}. \
                 Use an authorized surface whose policy permits this operation.",
                call.name, tier, max_tier
            ),
            "tier_limit",
            call.name.as_str(),
            Some(tier),
            Some(max_tier),
            "operator_approval",
            format!(
                "Surface 'native' allows up to tier {}; {} requires tier {}. The operator can approve this specific call or run it on an operator surface.",
                max_tier, call.name, tier
            ),
        ));
    }
    let operator_policy = explicit_native_tool_policy(runtime, call.name.as_str());
    let missing_store = operator_policy == NativeExplicitPolicy::MissingStore;
    match operator_policy {
        NativeExplicitPolicy::Policy(policy) if policy == "allow" => {}
        NativeExplicitPolicy::Policy(policy) if policy == "deny" => {
            return Err(native_tool_denied(
                format!("tool '{}' is denied by operator policy", call.name),
                "policy_denied",
                call.name.as_str(),
                Some(tier),
                Some(max_tier),
                "operator_policy_change",
                format!(
                    "Operator policy explicitly denies {}; the operator must change that tool policy before it can run.",
                    call.name
                ),
            ));
        }
        NativeExplicitPolicy::Policy(policy) if policy == "require-approval" => {
            return Err(native_tool_denied(
                format!("tool '{}' requires approval", call.name),
                "approval_required",
                call.name.as_str(),
                Some(tier),
                Some(max_tier),
                "operator_approval",
                format!(
                    "The operator must approve this specific {} call before it can run.",
                    call.name
                ),
            ));
        }
        NativeExplicitPolicy::Policy(_) => {
            return Err(native_tool_denied(
                format!(
                    "tool '{}' has an unrecognized operator policy and is denied",
                    call.name
                ),
                "policy_denied",
                call.name.as_str(),
                Some(tier),
                Some(max_tier),
                "none",
                "Fix the tool_permissions row policy to allow, deny or require-approval.".to_string(),
            ));
        }
        NativeExplicitPolicy::Unavailable => {
            return Err(native_tool_denied(
                format!("tool '{}' could not verify the operator permission store and is denied", call.name),
                "policy_denied", call.name.as_str(), Some(tier), Some(max_tier), "none",
                "Inspect or repair the operator permission store using the supported configuration tools; unavailable policy is not permission.".to_string(),
            ));
        }
        NativeExplicitPolicy::NoRow | NativeExplicitPolicy::MissingStore => {
            match load_native_manifest_policy(runtime, call.name.as_str(), tier) {
                NativeManifestPolicy::Allow if missing_store && tier > 0 => {
                    // A missing database or table could have contained an
                    // explicit per-tool denial. Do not silently restore a
                    // privileged allow from the lower-priority manifest.
                    return Err(native_tool_denied(
                        format!("tool '{}' cannot verify a privileged allow because the operator permission store is missing", call.name),
                        "policy_denied", call.name.as_str(), Some(tier), Some(max_tier), "none",
                        "Restore or initialize the supported operator permission store before running privileged tools; do not broaden the global tier.".to_string(),
                    ));
                }
                NativeManifestPolicy::Allow => {}
                NativeManifestPolicy::Approval(reason) => {
                    return Err(native_tool_denied(
                        format!("tool '{}' requires approval: {reason}", call.name),
                        "approval_required", call.name.as_str(), Some(tier), Some(max_tier), "operator_approval",
                        format!("The operator must authorize this specific {} call under the current policy before it can run.", call.name),
                    ));
                }
                NativeManifestPolicy::Invalid => {
                    return Err(native_tool_denied(
                        format!("tool '{}' cannot verify the persisted autonomy policy and is denied", call.name),
                        "policy_denied", call.name.as_str(), Some(tier), Some(max_tier), "none",
                        "Repair or migrate the persisted soul manifest using supported configuration tools; an invalid policy cannot grant authority.".to_string(),
                    ));
                }
            }
        }
    }
    match call.name.as_str() {
        "memphis_journal" => {
            let content = call
                .arguments
                .get("content")
                .and_then(Value::as_str)
                .ok_or_else(|| {
                    OperatorError::Message("memphis_journal requires content".to_string())
                })?;
            let tags = value_string_array(call.arguments.get("tags"));
            let result = run_native_journal(runtime, content, tags)?;
            let json = serde_json::to_string(&result)
                .map_err(|error| OperatorError::Json(error.to_string()))?;
            Ok((
                format!(
                    "journal memoryId={} indexed={}",
                    result.memory_id, result.indexed
                ),
                build_wrapped_segment("tool_output", json.as_str(), None, Some("memphis_journal")),
            ))
        }
        "memphis_recall" => {
            let query = call
                .arguments
                .get("query")
                .and_then(Value::as_str)
                .ok_or_else(|| {
                    OperatorError::Message("memphis_recall requires query".to_string())
                })?;
            let limit = value_usize(call.arguments.get("limit")).unwrap_or(5);
            let result = runtime.search_semantic(query, limit)?;
            let json = serde_json::to_string(&recall_result_with_sources(runtime, &result)?)
                .map_err(|error| OperatorError::Json(error.to_string()))?;
            Ok((
                format!("semantic recall hits={}", result.count),
                build_wrapped_segment("tool_output", json.as_str(), None, Some("memphis_recall")),
            ))
        }
        "memphis_search" => {
            let query = call
                .arguments
                .get("query")
                .and_then(Value::as_str)
                .ok_or_else(|| {
                    OperatorError::Message("memphis_search requires query".to_string())
                })?;
            let limit = value_usize(call.arguments.get("limit")).unwrap_or(5);
            let chain = call.arguments.get("chain").and_then(Value::as_str);
            let result = runtime.search_exact(query, limit, chain)?;
            let json = serde_json::to_string(&search_result_to_json(&result))
                .map_err(|error| OperatorError::Json(error.to_string()))?;
            Ok((
                format!("exact search hits={}", result.count),
                build_wrapped_segment("tool_output", json.as_str(), None, Some("memphis_search")),
            ))
        }
        "memphis_health" => {
            let snapshot = runtime.snapshot();
            let json = serde_json::to_string(&json!({
                "overview": snapshot.overview,
                "memory": snapshot.memory,
                "sessions": snapshot.sessions,
                "vault": snapshot.vault,
                "cases": snapshot.cases,
                "system": snapshot.system,
                "errors": {
                    "overview": snapshot.overview_error,
                    "memory": snapshot.memory_error,
                    "sessions": snapshot.sessions_error,
                    "vault": snapshot.vault_error,
                    "cases": snapshot.cases_error,
                    "system": snapshot.system_error,
                }
            }))
            .map_err(|error| OperatorError::Json(error.to_string()))?;
            Ok((
                "runtime health snapshot".to_string(),
                build_wrapped_segment("tool_output", json.as_str(), None, Some("memphis_health")),
            ))
        }
        "memphis_soul_read" => {
            let section = call.arguments.get("section").and_then(Value::as_str);
            let result = run_soul_read(runtime, section)?;
            let json = serde_json::to_string(&result)
                .map_err(|error| OperatorError::Json(error.to_string()))?;
            Ok((
                "soul memory snapshot".to_string(),
                build_wrapped_segment(
                    "tool_output",
                    json.as_str(),
                    None,
                    Some("memphis_soul_read"),
                ),
            ))
        }
        "memphis_soul_write" => {
            let updates = call.arguments.get("updates").cloned().ok_or_else(|| {
                OperatorError::Message("memphis_soul_write requires updates".to_string())
            })?;
            let result = run_soul_write(runtime, updates)?;
            let json = serde_json::to_string(&result)
                .map_err(|error| OperatorError::Json(error.to_string()))?;
            Ok((
                "soul memory updated".to_string(),
                build_wrapped_segment(
                    "tool_output",
                    json.as_str(),
                    None,
                    Some("memphis_soul_write"),
                ),
            ))
        }
        "memphis_case_query" => {
            let query_value = call.arguments.get("query").cloned().ok_or_else(|| {
                OperatorError::Message("memphis_case_query requires query".to_string())
            })?;
            let query = serde_json::from_value::<CaseQuery>(query_value)
                .map_err(|error| OperatorError::Json(error.to_string()))?;
            let index = CaseIndex::open(&runtime.config.case_index_path)
                .map_err(|error| OperatorError::Message(error.to_string()))?;
            let rows = index
                .query(&query)
                .map_err(|error| OperatorError::Message(error.to_string()))?;
            let json = serde_json::to_string(&json!({ "count": rows.len(), "entries": rows }))
                .map_err(|error| OperatorError::Json(error.to_string()))?;
            Ok((
                format!("case query rows={}", rows.len()),
                build_wrapped_segment(
                    "tool_output",
                    json.as_str(),
                    None,
                    Some("memphis_case_query"),
                ),
            ))
        }
        "memphis_case_append" => {
            let entry_value = call.arguments.get("entry").cloned().ok_or_else(|| {
                OperatorError::Message("memphis_case_append requires entry".to_string())
            })?;
            let entry = serde_json::from_value::<CaseEntry>(entry_value)
                .map_err(|error| OperatorError::Json(error.to_string()))?;
            let result = append_case_entry(runtime, &entry)?;
            let json = serde_json::to_string(&json!({
                "success": true,
                "index": result.index,
                "hash": result.hash,
                "timestamp": result.timestamp,
            }))
            .map_err(|error| OperatorError::Json(error.to_string()))?;
            Ok((
                format!("case appended index={}", result.index),
                build_wrapped_segment(
                    "tool_output",
                    json.as_str(),
                    None,
                    Some("memphis_case_append"),
                ),
            ))
        }
        "memphis_vault_list" => {
            let snapshot = runtime.snapshot();
            let json = serde_json::to_string(&snapshot.vault)
                .map_err(|error| OperatorError::Json(error.to_string()))?;
            Ok((
                "vault metadata listed".to_string(),
                build_wrapped_segment(
                    "tool_output",
                    json.as_str(),
                    None,
                    Some("memphis_vault_list"),
                ),
            ))
        }
        "memphis_code_read" => {
            use std::fs;
            use std::path::Path;

            let path_str = call
                .arguments
                .get("path")
                .and_then(Value::as_str)
                .ok_or_else(|| {
                    OperatorError::Message("memphis_code_read requires path".to_string())
                })?;
            let start_line = call
                .arguments
                .get("startLine")
                .and_then(Value::as_u64)
                .map(|v| v as usize);
            let end_line = call
                .arguments
                .get("endLine")
                .and_then(Value::as_u64)
                .map(|v| v as usize);
            let limit = call
                .arguments
                .get("limit")
                .and_then(Value::as_u64)
                .map(|v| v as usize);

            // The same rules the TypeScript arm applies, in the same
            // order: refuse vault material by segment name, then refuse a
            // path outside the configured read roots. With no roots
            // configured (the default) every path on the host is
            // readable — the tier carries the authorization, exactly as
            // `memphis_exec` at the same tier already could.
            let home = std::env::var("HOME").unwrap_or_else(|_| "/home/memphis".to_string());
            let home_path = Path::new(&home);
            let resolved = resolve_code_read_path(path_str, home_path);
            if let Err(reason) = assert_code_read_path_not_blocked(&resolved) {
                return Err(OperatorError::Message(reason));
            }
            if let Err(reason) = assert_code_read_within_read_roots(&resolved) {
                return Err(OperatorError::Message(reason));
            }

            let content = fs::read_to_string(&resolved)
                .map_err(|e| OperatorError::Message(format!("Failed to read file: {}", e)))?;

            let lines: Vec<&str> = split_code_read_lines(&content);
            let total_lines = lines.len();

            // The range is validated in one place, `code_read_range`,
            // and the same words are used by the TypeScript twin
            // (`src/mcp/tools/code-read.ts`). Before this, the two
            // bounds were clamped independently and then subtracted:
            // `end - start` on an inverted window (startLine 3640,
            // endLine 400) underflowed a `usize` and panicked the
            // chat worker on 2026-10-27.
            let range = resolve_code_read_range(total_lines, start_line, end_line, limit)
                .map_err(OperatorError::Message)?;

            let slice: Vec<&str> = lines.get(range.start..range.slice_end()).unwrap_or(&[]).to_vec();
            let mut result_content = slice.join("\n");
            let mut truncated = range.is_truncated();
            // The same marker the TypeScript arm appends, and the same
            // content cap: the model reads one shape on both surfaces.
            if truncated {
                result_content.push_str("\n... (truncated)");
            } else if result_content.chars().count() > CODE_READ_MAX_CONTENT_CHARS {
                result_content = result_content
                    .chars()
                    .take(CODE_READ_MAX_CONTENT_CHARS)
                    .collect::<String>()
                    + "\n... (truncated)";
                truncated = true;
            }

            let json = serde_json::json!({
                "path": path_str,
                "content": result_content,
                "lineCount": slice.len(),
                "totalLines": total_lines,
                "truncated": truncated
            });

            Ok((
                format!("read {} lines (of {})", slice.len(), total_lines),
                build_wrapped_segment(
                    "tool_output",
                    &serde_json::to_string(&json).unwrap(),
                    None,
                    Some("memphis_code_read"),
                ),
            ))
        }
        "memphis_grep" => {
            let pattern = call
                .arguments
                .get("pattern")
                .and_then(Value::as_str)
                .ok_or_else(|| {
                    OperatorError::Message("memphis_grep requires pattern".to_string())
                })?;
            let home = std::env::var("HOME").unwrap_or_else(|_| "/home/memphis".to_string());
            let home_path = std::path::Path::new(&home);
            let memphis_dir = home_path.join("memphis");
            let base_path = call
                .arguments
                .get("path")
                .and_then(Value::as_str)
                .map(|p| resolve_code_read_path(p, home_path))
                .unwrap_or_else(|| memphis_dir.clone());
            let base = std::path::Path::new(&base_path);
            // The read scope: the tier carries the authorization, and
            // `MEMPHIS_CODE_READ_ROOTS` narrows it when set. Vault
            // material stays refused — the output is indexed.
            if let Err(reason) = assert_code_read_path_not_blocked(base) {
                return Err(OperatorError::Message(reason));
            }
            if let Err(reason) = assert_code_read_within_read_roots(base) {
                return Err(OperatorError::Message(reason));
            }
            // The registry names the result cap `limit`; the native arm
            // called it `maxResults`, so a caller that learned the
            // registry's shape silently got the default instead of the
            // cap it asked for. The old name still works.
            let max_results = value_usize(call.arguments.get("limit"))
                .or_else(|| value_usize(call.arguments.get("maxResults")))
                .unwrap_or(50)
                .min(200);
            // `context` and `ignoreCase` are in the registry too, and
            // the native arm ignored them: a caller asking for two
            // lines of context got one, and a caller asking for a
            // case-insensitive search got a case-sensitive one.
            let context =
                value_usize(call.arguments.get("context")).map(|value| value.to_string());
            let ignore_case = call
                .arguments
                .get("ignoreCase")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            let glob_filter = call
                .arguments
                .get("glob")
                .and_then(Value::as_str)
                .unwrap_or("");

            let mut args = vec!["grep", "-rn", "--max-count=1"];
            // Vault material inside the searched directory: the directory is
            // not a secret, but a file inside it can be, and the output is
            // indexed — the same rule the TypeScript arm applies.
            let mut excludes: Vec<String> = Vec::new();
            // `--exclude` matches the file name against a glob, so `.env*`
            // is needed to cover `.env.production` too: `--exclude=.env`
            // matches only a file named exactly `.env`.
            for excluded in [".env*", "vault-state.json", "vault-entries.json"] {
                excludes.push(format!("--exclude={excluded}"));
            }
            for exclude in &excludes {
                args.push(exclude.as_str());
            }
            if ignore_case {
                args.push("-i");
            }
            if let Some(context) = context.as_deref() {
                args.push("-C");
                args.push(context);
            }
            if !glob_filter.is_empty() {
                args.push("--include");
                args.push(glob_filter);
            }
            args.push(pattern);
            let base_path_string = base_path.to_string_lossy().to_string();
            args.push(&base_path_string);

            let output = std::process::Command::new(args[0])
                .args(&args[1..])
                .output()
                .map_err(|e| OperatorError::Message(format!("grep failed: {}", e)))?;

            let stdout = String::from_utf8_lossy(&output.stdout);
            let lines: Vec<&str> = stdout.lines().take(max_results).collect();
            let json = serde_json::json!({
                "pattern": pattern,
                "matches": lines,
                "count": lines.len(),
                "truncated": stdout.lines().count() > max_results
            });
            Ok((
                format!("grep hits={}", lines.len()),
                build_wrapped_segment(
                    "tool_output",
                    &serde_json::to_string(&json).unwrap(),
                    None,
                    Some("memphis_grep"),
                ),
            ))
        }
        "memphis_glob" => {
            let pattern = call
                .arguments
                .get("pattern")
                .and_then(Value::as_str)
                .ok_or_else(|| {
                    OperatorError::Message("memphis_glob requires pattern".to_string())
                })?;
            let home = std::env::var("HOME").unwrap_or_else(|_| "/home/memphis".to_string());
            let home_path = std::path::Path::new(&home);
            let memphis_dir = home_path.join("memphis");
            let base_path = call
                .arguments
                .get("path")
                .and_then(Value::as_str)
                .map(|p| resolve_code_read_path(p, home_path))
                .unwrap_or_else(|| memphis_dir.clone());
            let base = std::path::Path::new(&base_path);
            // The read scope: the tier carries the authorization, and
            // `MEMPHIS_CODE_READ_ROOTS` narrows it when set. Vault
            // material stays refused — the output is indexed.
            if let Err(reason) = assert_code_read_path_not_blocked(base) {
                return Err(OperatorError::Message(reason));
            }
            if let Err(reason) = assert_code_read_within_read_roots(base) {
                return Err(OperatorError::Message(reason));
            }

            // The registry names the cap `limit`; the native arm had a
            // hardcoded 200 and ignored the argument entirely.
            let limit = value_usize(call.arguments.get("limit")).unwrap_or(100).min(500);

            let output = std::process::Command::new("find")
                .arg(&base_path)
                .arg("-name")
                .arg(pattern)
                .arg("-type")
                .arg("f")
                .output()
                .map_err(|e| OperatorError::Message(format!("glob/find failed: {}", e)))?;

            let stdout = String::from_utf8_lossy(&output.stdout);
            // Vault material inside the searched directory: the file list is
            // indexed — the same rule the TypeScript arm applies.
            let files: Vec<&str> = stdout
                .lines()
                .filter(|line| {
                    let name = std::path::Path::new(line)
                        .file_name()
                        .map(|n| n.to_string_lossy().to_string())
                        .unwrap_or_default();
                    name != ".env"
                        && !name.starts_with(".env.")
                        && name != "vault-state.json"
                        && name != "vault-entries.json"
                })
                .take(limit)
                .collect();
            let json = serde_json::json!({
                "pattern": pattern,
                "files": files,
                "count": files.len()
            });
            Ok((
                format!("glob files={}", files.len()),
                build_wrapped_segment(
                    "tool_output",
                    &serde_json::to_string(&json).unwrap(),
                    None,
                    Some("memphis_glob"),
                ),
            ))
        }
        "memphis_git" => {
            // The registry names the subcommand and its arguments
            // separately; the native arm took one whitespace-separated
            // string under the name `command`, so a caller that learned
            // the registry's shape was refused outright. The old shape
            // still works.
            let (subcommand, git_args): (String, Vec<String>) =
                match call.arguments.get("subcommand").and_then(Value::as_str) {
                    Some(subcommand) => (
                        subcommand.to_string(),
                        value_string_array(call.arguments.get("args")),
                    ),
                    None => {
                        let command = call
                            .arguments
                            .get("command")
                            .and_then(Value::as_str)
                            .ok_or_else(|| {
                                OperatorError::Message(
                                    "memphis_git requires subcommand".to_string(),
                                )
                            })?;
                        let mut parts = command.split_whitespace();
                        let subcommand = parts.next().unwrap_or("").to_string();
                        (
                            subcommand,
                            parts.map(|part| part.to_string()).collect(),
                        )
                    }
                };
            let home = std::env::var("HOME").unwrap_or_else(|_| "/home/memphis".to_string());
            let memphis_dir = std::path::Path::new(&home).join("memphis");

            // Only allow read-only git subcommands
            let read_only = [
                "log",
                "status",
                "diff",
                "show",
                "branch",
                "tag",
                "blame",
                "shortlog",
                "describe",
                "rev-parse",
                "ls-files",
                "remote",
            ];
            let subcmd = subcommand.split_whitespace().next().unwrap_or("");
            if !read_only.contains(&subcmd) {
                return Err(OperatorError::Message(format!(
                    "memphis_git: '{}' is not a read-only git subcommand",
                    subcmd
                )));
            }

            // A command name alone does not make git read-only: branch/tag
            // and remote have mutating forms, while diff/log can write with
            // --output. These surfaces require explicit exec instead.
            if matches!(subcmd, "branch" | "tag" | "remote") && !git_args.is_empty()
                || git_args.iter().any(|arg| arg == "--output" || arg.starts_with("--output="))
                || matches!(subcmd, "diff" | "log" | "show") && git_args.iter().any(|arg| arg == "-o" || (arg.starts_with("-o") && arg.len() > 2))
                || git_args.iter().any(|arg| arg == "--ext-diff" || arg == "--textconv")
            {
                return Err(OperatorError::Message("memphis_git permits only read-only forms; use an authorized exec for mutations".into()));
            }
            let mut process = std::process::Command::new("git");
            process.arg("-c").arg("core.fsmonitor=false")
                .arg("-C").arg(&memphis_dir).arg(&subcommand)
                .env("GIT_PAGER", "cat").env("GIT_TERMINAL_PROMPT", "0")
                .env("GIT_OPTIONAL_LOCKS", "0");
            if matches!(subcmd, "diff" | "log" | "show") {
                process.arg("--no-ext-diff").arg("--no-textconv");
            }
            process.args(&git_args);
            let output = run_bounded_process(process, 60_000, cancel_flag)?;

            let stdout = cut_on_char_boundary(&output.stdout, 32_000);
            let stderr = cut_on_char_boundary(&output.stderr, 8_000);
            let truncated = String::from_utf8_lossy(&output.stdout).len() > 32_000
                || String::from_utf8_lossy(&output.stderr).len() > 8_000 || output.truncated;
            let json = serde_json::json!({
                "command": format!("git {}", subcommand),
                "stdout": stdout,
                "stderr": stderr,
                "exitCode": output.exit_code,
                "truncated": truncated
            });
            Ok((
                format!("git {} exit={}", subcmd, output.exit_code),
                build_wrapped_segment(
                    "tool_output",
                    &serde_json::to_string(&json).unwrap(),
                    None,
                    Some("memphis_git"),
                ),
            ))
        }
        "memphis_web_fetch" => {
            let url = call
                .arguments
                .get("url")
                .and_then(Value::as_str)
                .ok_or_else(|| {
                    OperatorError::Message("memphis_web_fetch requires url".to_string())
                })?;
            // The same number the TypeScript arm uses, and the same
            // ceiling the tool schema advertises.
            let max_bytes = call
                .arguments
                .get("maxBytes")
                .and_then(Value::as_u64)
                .unwrap_or(WEB_FETCH_MAX_BYTES as u64)
                .min(WEB_FETCH_MAX_BYTES as u64) as usize;

            // The gateway surface has refused private and internal
            // targets since ADR-007. The native arm called `ureq`
            // directly, with no guard at all, so the same request was
            // refused on one surface and allowed on the other -- on the
            // one the operator drives. Redirects are followed by hand,
            // every hop checked, because a public URL may redirect into
            // the private network.
            let timeout = std::time::Duration::from_millis(web_fetch_timeout_ms());
            // The private-network policy comes from the runtime
            // configuration, not from the process environment: a runtime
            // built with an explicit configuration must behave the same
            // way whatever the ambient environment says. The operator's
            // own `.env` opens the private network, and that variable is
            // exported into the environment the tests run in -- so a
            // guard that read the environment had NO coverage on the
            // operator's machine.
            let allow_private = allow_private_network_in(&runtime.config().raw_env);
            let mut current = url.to_string();
            let mut raw: Vec<u8> = Vec::new();
            let mut hops = 0usize;
            loop {
                assert_url_safe_with(&current, allow_private).map_err(OperatorError::Message)?;
                let agent = ureq::AgentBuilder::new()
                    .timeout(timeout)
                    .redirects(0)
                    .build();
                let response = agent
                    .get(&current)
                    .call()
                    .map_err(|e| OperatorError::Message(format!("web_fetch failed: {}", e)))?;
                if (300..400).contains(&response.status()) {
                    if hops >= WEB_FETCH_MAX_REDIRECTS {
                        return Err(OperatorError::Message(
                            "web_fetch failed: too many redirects".to_string(),
                        ));
                    }
                    let location = response.header("location").ok_or_else(|| {
                        OperatorError::Message(
                            "web_fetch failed: redirect without a location".to_string(),
                        )
                    })?;
                    current =
                        resolve_redirect(&current, location).map_err(OperatorError::Message)?;
                    hops += 1;
                    continue;
                }
                // The body is read as bytes and cut on a character
                // boundary. Reading it straight into a String failed the
            // whole fetch when the cut landed in the middle of a
            // multi-byte character -- so a page with Polish text failed
            // depending on where the byte boundary happened to fall.
                response
                    .into_reader()
                    .take(max_bytes as u64)
                    .read_to_end(&mut raw)
                    .map_err(|e| OperatorError::Message(format!("web_fetch read failed: {}", e)))?;
                break;
            }
            let mut body = cut_on_char_boundary(&raw, max_bytes);

            let truncated = raw.len() >= max_bytes;
            let json = serde_json::json!({
                "url": url,
                "content": body,
                "bytes": raw.len(),
                "truncated": truncated
            });
            Ok((
                format!("fetched {} bytes", body.len()),
                build_wrapped_segment(
                    "tool_output",
                    &serde_json::to_string(&json).unwrap(),
                    None,
                    Some("memphis_web_fetch"),
                ),
            ))
        }
        "memphis_brave_search" => {
            let query = call
                .arguments
                .get("query")
                .and_then(Value::as_str)
                .ok_or_else(|| {
                    OperatorError::Message("memphis_brave_search requires query".to_string())
                })?;
            let input = BraveSearchInput {
                query: query.to_string(),
                limit: call.arguments.get("limit").and_then(Value::as_f64),
                country: call
                    .arguments
                    .get("country")
                    .and_then(Value::as_str)
                    .map(str::to_string),
                search_lang: call
                    .arguments
                    .get("search_lang")
                    .and_then(Value::as_str)
                    .map(str::to_string),
            };
            // The arm resolves its own credential: the daemon's
            // environment carries `BRAVE_API_KEY=VAULT:brave_api_key`,
            // so an arm that trusted the environment refused to work on
            // the surface that serves Telegram and HTTP.
            let output = run_brave_search(runtime.config(), &input);
            if let Some(error) = output.error.clone() {
                return Err(OperatorError::Message(error));
            }
            let json = serde_json::to_value(&output).unwrap_or(Value::Null);
            Ok((
                format!("{} results", output.count),
                build_wrapped_segment(
                    "tool_output",
                    &serde_json::to_string(&json).unwrap_or_default(),
                    None,
                    Some("memphis_brave_search"),
                ),
            ))
        }
        "memphis_exec" => {
            let command = call
                .arguments
                .get("command")
                .and_then(Value::as_str)
                .ok_or_else(|| {
                    OperatorError::Message("memphis_exec requires command".to_string())
                })?;

            let timeout_ms = runtime.config().env("MEMPHIS_EXEC_TIMEOUT_MS")
                .and_then(|value| value.parse::<u64>().ok())
                .filter(|value| (1..=86_400_000).contains(value))
                .unwrap_or(3_600_000);
            let output = run_bounded_exec(command, timeout_ms, cancel_flag)?;
            let stdout = cut_on_char_boundary(&output.stdout, 32_000);
            let stderr = cut_on_char_boundary(&output.stderr, 32_000);
            let truncated = output.truncated || String::from_utf8_lossy(&output.stdout).len() > 32_000
                || String::from_utf8_lossy(&output.stderr).len() > 32_000;

            let json = serde_json::json!({
                "command": command,
                "exitCode": output.exit_code,
                "stdout": stdout,
                "stderr": stderr,
                "truncated": truncated
            });

            Ok((
                format!("exit={}", output.exit_code),
                build_wrapped_segment(
                    "tool_output",
                    &serde_json::to_string(&json).unwrap(),
                    None,
                    Some("memphis_exec"),
                ),
            ))
        }
        "memphis_test" => {
            let suite = call
                .arguments
                .get("suite")
                .and_then(Value::as_str)
                .unwrap_or("all");
            let filter = call.arguments.get("filter").and_then(Value::as_str);
            let home = std::env::var("HOME").unwrap_or_else(|_| "/home/memphis".to_string());
            let memphis_dir = std::path::Path::new(&home).join("memphis");

            let mut results = Vec::new();

            if suite == "rust" || suite == "all" {
                let mut cmd = std::process::Command::new("cargo");
                cmd.arg("test").current_dir(&memphis_dir);
                if let Some(f) = filter {
                    cmd.arg(f);
                }
                let output = cmd
                    .output()
                    .map_err(|e| OperatorError::Message(format!("cargo test failed: {}", e)))?;
                results.push(serde_json::json!({
                    "suite": "rust",
                    "exitCode": output.status.code().unwrap_or(1),
                    "stdout": &String::from_utf8_lossy(&output.stdout)[..output.stdout.len().min(16000)],
                    "stderr": &String::from_utf8_lossy(&output.stderr)[..output.stderr.len().min(16000)],
                }));
            }
            if suite == "ts" || suite == "all" {
                let mut cmd = std::process::Command::new("npm");
                cmd.arg("test").current_dir(&memphis_dir);
                let output = cmd
                    .output()
                    .map_err(|e| OperatorError::Message(format!("npm test failed: {}", e)))?;
                results.push(serde_json::json!({
                    "suite": "ts",
                    "exitCode": output.status.code().unwrap_or(1),
                    "stdout": &String::from_utf8_lossy(&output.stdout)[..output.stdout.len().min(16000)],
                    "stderr": &String::from_utf8_lossy(&output.stderr)[..output.stderr.len().min(16000)],
                }));
            }

            let json = serde_json::to_string(&serde_json::json!({ "results": results }))
                .map_err(|e| OperatorError::Json(e.to_string()))?;
            Ok((
                format!("test suite={}", suite),
                build_wrapped_segment("tool_output", &json, None, Some("memphis_test")),
            ))
        }
        "memphis_self_modify" => {
            use std::fs;

            let path_str = call
                .arguments
                .get("path")
                .and_then(Value::as_str)
                .ok_or_else(|| {
                    OperatorError::Message("memphis_self_modify requires path".to_string())
                })?;
            let content = call
                .arguments
                .get("content")
                .and_then(Value::as_str)
                .ok_or_else(|| {
                    OperatorError::Message("memphis_self_modify requires content".to_string())
                })?;
            let mode = call
                .arguments
                .get("mode")
                .and_then(Value::as_str)
                .unwrap_or("write");

            // Refuse before touching the filesystem. The MCP surface has
            // run this scan since the code-change profile landed; the native
            // tool did not, so content that gets refused over MCP would have
            // been written verbatim here -- on the authoritative surface.
            if let Err((pattern_id, reason)) = scan_code_change_content(content) {
                emit_runtime_security_event(
                    runtime,
                    "content_scan.self_modify.blocked",
                    "blocked",
                    json!({
                        "patternId": pattern_id,
                        "reason": reason,
                        "profile": "code-change",
                        "path": path_str,
                        "contentHash": sha256_hex(content.as_bytes()),
                    }),
                )?;
                return Err(OperatorError::Message(format!(
                    "Blocked self-modify content for {path_str}: {reason}"
                )));
            }

            let home = std::env::var("HOME").unwrap_or_else(|_| "/home/memphis".to_string());
            let home_path = std::path::Path::new(&home);
            // The rules the read path applies, in the same words: resolve
            // the path the way the other arm resolves it, refuse the
            // blocked segments by name, and refuse a target that leaves
            // ~/memphis/ through a symlink.
            //
            // Checking only that the path sat under ~/memphis/ left the
            // write path able to write .env, .git/ and node_modules/ --
            // the very segments the read path refuses -- and to write
            // through a symlink straight out of the workspace.
            let resolved = resolve_code_read_path(path_str, home_path);
            if let Err(reason) = assert_code_read_path_not_write_blocked(&resolved) {
                return Err(OperatorError::Message(reason));
            }
            if let Err(reason) = assert_code_read_write_contained(&resolved, home_path) {
                return Err(OperatorError::Message(reason));
            }

            // Queue only a proposal. Operator authentication and all code
            // writes happen later in the local Node CLI, never in the model.
            if call.arguments.get("passphrase").is_some() {
                return Err(OperatorError::Message("Do not send a passphrase to the agent; use local evolve prepare".into()));
            }
            if mode != "write" {
                return Err(OperatorError::Message("Submit complete replacement content; append is not supported".into()));
            }
            let root = fs::canonicalize(&runtime.config.runtime_root)
                .map_err(|_| OperatorError::Message("runtime repository root is unavailable".into()))?;
            let relative = resolved.strip_prefix(&runtime.config.runtime_root)
                .map_err(|_| OperatorError::Message("path is outside the active runtime repository".into()))?;
            let relative = relative.to_str().ok_or_else(|| OperatorError::Message("path is not valid UTF-8".into()))?;
            if relative.is_empty() || relative.split('/').any(|part| part.is_empty() || part.starts_with('.') || part == "dist" || part == "node_modules" || part == "vault") || relative.contains('\\') {
                return Err(OperatorError::Message("request contains a forbidden file path".into()));
            }
            let mut changes = serde_json::Map::new();
            changes.insert(relative.to_string(), Value::String(content.to_string()));
            let payload = serde_json::to_string(&json!({
                "intent": format!("Native proposal: {relative}"),
                "files": [relative], "changes": changes,
            })).map_err(|error| OperatorError::Json(error.to_string()))?;
            if payload.len() > 1_048_576 { return Err(OperatorError::Message("evolution request exceeds one MiB".into())); }
            let digest = sha256_hex(payload.as_bytes());
            let db = crate::chat_session::open_sqlite_rw(&runtime.config.database_path)?;
            db.execute_batch("CREATE TABLE IF NOT EXISTS evolve_requests (id TEXT PRIMARY KEY, root TEXT NOT NULL, payload TEXT NOT NULL, digest TEXT NOT NULL, status TEXT NOT NULL CHECK(status IN ('pending','preparing','prepared','failed')), created_at TEXT NOT NULL, expires_at_ms INTEGER NOT NULL, session_id TEXT)")
                .map_err(|error| OperatorError::Sqlite(error.to_string()))?;
            let id: String = db.query_row("SELECT lower(hex(randomblob(16)))", [], |row| row.get(0))
                .map_err(|error| OperatorError::Sqlite(error.to_string()))?;
            let now = Utc::now();
            db.execute("INSERT INTO evolve_requests VALUES (?,?,?,?,?,?,?,?)", rusqlite::params![
                id, root.to_string_lossy().as_ref(), payload, digest, "pending", now.to_rfc3339(),
                now.timestamp_millis() + 86_400_000_i64, Option::<String>::None,
            ]).map_err(|error| OperatorError::Sqlite(error.to_string()))?;
            let json = json!({"status":"operator-review-required", "requestId":id, "digest":digest,
                "action": format!("Run memphis evolve prepare {id} in a local terminal.")});
            let serialized = serde_json::to_string(&json).map_err(|error| OperatorError::Json(error.to_string()))?;
            Ok((format!("proposed change for local review: {id}"),
                build_wrapped_segment("tool_output", &serialized, None, Some("memphis_self_modify"))))
        }

        "memphis_classify" => {
            let state = call
                .arguments
                .get("state")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|value| !value.is_empty())
                .ok_or_else(|| {
                    OperatorError::Message(
                        "memphis_classify requires a non-empty state".to_string(),
                    )
                })?
                .to_string();
            let question = call
                .arguments
                .get("question")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|value| !value.is_empty())
                .ok_or_else(|| {
                    OperatorError::Message(
                        "memphis_classify requires a non-empty question".to_string(),
                    )
                })?
                .to_string();

            let criteria = call
                .arguments
                .get("criteria")
                .and_then(Value::as_object)
                .ok_or_else(|| {
                    OperatorError::Message(
                        "memphis_classify requires criteria as a {key: description} object"
                            .to_string(),
                    )
                })?;
            let options: Vec<(String, String)> = criteria
                .iter()
                .filter_map(|(key, value)| {
                    value
                        .as_str()
                        .map(|description| (key.clone(), description.to_string()))
                })
                .collect();
            if options.len() < 2 {
                return Err(OperatorError::Message(
                    "memphis_classify requires at least two criteria options; one option carries no decision".to_string(),
                ));
            }
            if options.len() > 10 {
                return Err(OperatorError::Message(format!(
                    "memphis_classify supports at most 10 options, got {}",
                    options.len()
                )));
            }

            let question_type = match call.arguments.get("type") {
                None => "choice",
                Some(Value::String(value))
                    if matches!(value.as_str(), "choice" | "noul" | "score") =>
                {
                    value
                }
                _ => {
                    return Err(OperatorError::Message(
                        "memphis_classify type must be choice, noul or score".to_string(),
                    ))
                }
            }
            .to_string();
            if question_type == "score"
                && options
                    .iter()
                    .enumerate()
                    .any(|(i, (key, _))| key != &i.to_string())
            {
                return Err(OperatorError::Message(
                    "memphis_classify score object keys must be ordered positions 0..n-1"
                        .to_string(),
                ));
            }
            let threshold = match call.arguments.get("threshold") {
                None => None,
                Some(value) => Some(
                    value
                        .as_f64()
                        .filter(|value| value.is_finite() && (0.0..=1.0).contains(value))
                        .ok_or_else(|| {
                            OperatorError::Message(
                                "memphis_classify threshold must be a finite number from 0 to 1"
                                    .to_string(),
                            )
                        })?,
                ),
            };
            let orders = match call.arguments.get("orders") {
                None => 2,
                Some(value) if value.as_f64() == Some(1.0) => 1,
                Some(value) if value.as_f64() == Some(2.0) => 2,
                _ => {
                    return Err(OperatorError::Message(
                        "memphis_classify orders must be 1 or 2".to_string(),
                    ))
                }
            };

            let url = std::env::var("MEMPHIS_BASAL_URL")
                .ok()
                .map(|value| value.trim().to_string())
                .filter(|value| !value.is_empty())
                .unwrap_or_else(|| BASAL_DEFAULT_URL.to_string());

            let mut criteria_map = serde_json::Map::new();
            for (key, description) in &options {
                criteria_map.insert(key.clone(), Value::String(description.clone()));
            }
            let mut question_spec = json!({
                "type": question_type,
                "instructions": question,
                "criteria": Value::Object(criteria_map),
            });
            if let Some(value) = threshold {
                question_spec["threshold"] = json!(value);
            }
            let payload = json!({
                "state": state,
                "orders": orders,
                "questions": { "k": question_spec },
            });

            let deadline =
                std::time::Instant::now() + std::time::Duration::from_secs(BASAL_TIMEOUT_SECS);
            let response = ureq::post(&url)
                .timeout(std::time::Duration::from_secs(BASAL_TIMEOUT_SECS))
                .send_json(&payload)
                .map_err(|error| match error {
                    ureq::Error::Status(status, _) => OperatorError::Message(format!("memphis_classify: BASAL service returned HTTP {status}")),
                    _ => OperatorError::Message("memphis_classify: BASAL request failed; start it with: systemctl --user start memphis-basal-td".to_string()),
                })?;
            let body = read_basal_json(response)?;
            let effective_threshold = match threshold {
                Some(value) => value,
                None => basal_threshold_from_service(
                    &url,
                    body.get("model").and_then(Value::as_str),
                    deadline,
                )?,
            };
            let expected_keys: Vec<String> = options.iter().map(|(key, _)| key.clone()).collect();
            let json = classify_reply_to_json(
                &body,
                &question_type,
                &question,
                &state,
                Some(effective_threshold),
                orders,
                &expected_keys,
            )?;
            let confidence = json
                .get("confidence")
                .and_then(Value::as_f64)
                .unwrap_or(0.0);
            let auto = json.get("auto").and_then(Value::as_bool).unwrap_or(false);
            let latency_ms = json.get("latencyMs").and_then(Value::as_i64).unwrap_or(-1);
            let choice = json
                .get("choice")
                .and_then(Value::as_str)
                .map(|value| value.to_string())
                .unwrap_or_else(|| "-".to_string());
            Ok((
                format!(
                    "classify {choice} confidence={:.3} auto={} latencyMs={}",
                    confidence, auto, latency_ms
                ),
                build_wrapped_segment(
                    "tool_output",
                    &json.to_string(),
                    None,
                    Some("memphis_classify"),
                ),
            ))
        }
        "memphis_cron_script" => {
            let action = call
                .arguments
                .get("action")
                .and_then(Value::as_str)
                .unwrap_or("list");
            let home = std::env::var("HOME").unwrap_or_else(|_| "/home/memphis".to_string());
            let cron_dir = std::path::Path::new(&home).join("memphis").join("crons");

            match action {
                "list" => {
                    use std::os::unix::fs::PermissionsExt;
                    let mut entries = Vec::new();
                    if cron_dir.is_dir() {
                        if let Ok(dir) = std::fs::read_dir(&cron_dir) {
                            for entry in dir.flatten() {
                                let name = entry.file_name().to_string_lossy().to_string();
                                if name.ends_with(".sh")
                                    || name.ends_with(".ts")
                                    || name.ends_with(".js")
                                {
                                    let meta = entry.metadata().ok();
                                    let executable = meta
                                        .as_ref()
                                        .map(|m| m.permissions().mode() & 0o111 != 0)
                                        .unwrap_or(false);
                                    entries.push(serde_json::json!({
                                        "name": name,
                                        "path": entry.path().to_string_lossy(),
                                        "enabled": executable,
                                        "size": meta.map(|m| m.len()).unwrap_or(0),
                                    }));
                                }
                            }
                        }
                    }
                    let json = serde_json::json!({
                        "action": "list",
                        "cronDir": cron_dir.to_string_lossy(),
                        "entries": entries,
                        "count": entries.len()
                    });
                    Ok((
                        format!("cron entries={}", entries.len()),
                        build_wrapped_segment(
                            "tool_output",
                            &serde_json::to_string(&json).unwrap(),
                            None,
                            Some("memphis_cron_script"),
                        ),
                    ))
                }
                "add" => {
                    let name = call
                        .arguments
                        .get("name")
                        .and_then(Value::as_str)
                        .ok_or_else(|| {
                            OperatorError::Message("cron add requires name".to_string())
                        })?;
                    // The script file carries the expression in its
                    // `# schedule:` header — the format the crons bridge
                    // reads. The argument is named `cron` because that is
                    // the word every other surface uses for a cron
                    // expression.
                    let schedule = call
                        .arguments
                        .get("cron")
                        .and_then(Value::as_str)
                        .unwrap_or("0 * * * *");
                    let script = call
                        .arguments
                        .get("script")
                        .and_then(Value::as_str)
                        .ok_or_else(|| {
                            OperatorError::Message("cron add requires script".to_string())
                        })?;

                    std::fs::create_dir_all(&cron_dir).map_err(|e| {
                        OperatorError::Message(format!("Failed to create crons dir: {}", e))
                    })?;

                    // Create the script file
                    let filename = if name.ends_with(".sh") {
                        name.to_string()
                    } else {
                        format!("{}.sh", name)
                    };
                    let file_path = cron_dir.join(&filename);
                    let full_script = format!(
                        "#!/usr/bin/env bash\n# schedule: {}\nset -euo pipefail\n\n{}\n",
                        schedule, script
                    );
                    std::fs::write(&file_path, &full_script).map_err(|e| {
                        OperatorError::Message(format!("Failed to write cron script: {}", e))
                    })?;

                    // Make executable
                    use std::os::unix::fs::PermissionsExt;
                    std::fs::set_permissions(&file_path, std::fs::Permissions::from_mode(0o755))
                        .map_err(|e| {
                            OperatorError::Message(format!("Failed to set permissions: {}", e))
                        })?;

                    let json = serde_json::json!({
                        "action": "add",
                        "name": filename,
                        "schedule": schedule,
                        "path": file_path.to_string_lossy(),
                        "success": true
                    });
                    Ok((
                        format!("cron added: {}", filename),
                        build_wrapped_segment(
                            "tool_output",
                            &serde_json::to_string(&json).unwrap(),
                            None,
                            Some("memphis_cron_script"),
                        ),
                    ))
                }
                "remove" => {
                    let name = call
                        .arguments
                        .get("name")
                        .and_then(Value::as_str)
                        .ok_or_else(|| {
                            OperatorError::Message("cron remove requires name".to_string())
                        })?;
                    let file_path = cron_dir.join(name);
                    if file_path.exists() {
                        std::fs::remove_file(&file_path).map_err(|e| {
                            OperatorError::Message(format!("Failed to remove: {}", e))
                        })?;
                    }
                    let json = serde_json::json!({
                        "action": "remove",
                        "name": name,
                        "success": true
                    });
                    Ok((
                        format!("cron removed: {}", name),
                        build_wrapped_segment(
                            "tool_output",
                            &serde_json::to_string(&json).unwrap(),
                            None,
                            Some("memphis_cron_script"),
                        ),
                    ))
                }
                "enable" => {
                    use std::os::unix::fs::PermissionsExt;
                    let name = call
                        .arguments
                        .get("name")
                        .and_then(Value::as_str)
                        .ok_or_else(|| {
                            OperatorError::Message("cron enable requires name".to_string())
                        })?;
                    let file_path = cron_dir.join(name);
                    if !file_path.exists() {
                        return Err(OperatorError::Message(format!(
                            "Cron script not found: {}",
                            name
                        )));
                    }
                    std::fs::set_permissions(&file_path, std::fs::Permissions::from_mode(0o755))
                        .map_err(|e| OperatorError::Message(format!("Failed to enable: {}", e)))?;
                    let json =
                        serde_json::json!({ "action": "enable", "name": name, "success": true });
                    Ok((
                        format!("cron enabled: {}", name),
                        build_wrapped_segment(
                            "tool_output",
                            &serde_json::to_string(&json).unwrap(),
                            None,
                            Some("memphis_cron_script"),
                        ),
                    ))
                }
                "disable" => {
                    use std::os::unix::fs::PermissionsExt;
                    let name = call
                        .arguments
                        .get("name")
                        .and_then(Value::as_str)
                        .ok_or_else(|| {
                            OperatorError::Message("cron disable requires name".to_string())
                        })?;
                    let file_path = cron_dir.join(name);
                    if !file_path.exists() {
                        return Err(OperatorError::Message(format!(
                            "Cron script not found: {}",
                            name
                        )));
                    }
                    std::fs::set_permissions(&file_path, std::fs::Permissions::from_mode(0o644))
                        .map_err(|e| OperatorError::Message(format!("Failed to disable: {}", e)))?;
                    let json =
                        serde_json::json!({ "action": "disable", "name": name, "success": true });
                    Ok((
                        format!("cron disabled: {}", name),
                        build_wrapped_segment(
                            "tool_output",
                            &serde_json::to_string(&json).unwrap(),
                            None,
                            Some("memphis_cron_script"),
                        ),
                    ))
                }
                other => Err(OperatorError::Message(format!(
                    "memphis_cron_script: unknown action '{}'. Use list, add, remove, enable, disable.",
                    other
                ))),
            }
        }
        "memphis_chain_query" => {
            let chain_name = call
                .arguments
                .get("chain")
                .and_then(Value::as_str)
                .ok_or_else(|| {
                    OperatorError::Message("memphis_chain_query requires chain".to_string())
                })?;
            let contains = call.arguments.get("contains").and_then(Value::as_str);
            let tag_filter = call.arguments.get("tag").and_then(Value::as_str);
            let limit = call
                .arguments
                .get("limit")
                .and_then(Value::as_u64)
                .unwrap_or(20) as usize;

            validate_chain_name(chain_name)?;
            let chain_dir = runtime.config.data_dir.join("chains").join(chain_name);

            if !chain_dir.exists() {
                let json = serde_json::json!({
                    "chain": chain_name,
                    "blocks": [],
                    "total": 0,
                    "message": format!("chain '{}' not found", chain_name)
                });
                return Ok((
                    format!("chain_query: {} not found", chain_name),
                    build_wrapped_segment(
                        "tool_output",
                        &serde_json::to_string(&json).unwrap(),
                        None,
                        Some("memphis_chain_query"),
                    ),
                ));
            }

            let mut blocks: Vec<serde_json::Value> = read_chain_blocks(&chain_dir)?
                .into_iter()
                .map(|block| {
                    json!({
                        "index": block.index,
                        "timestamp": block.timestamp,
                        "chain": block.chain,
                        "data": block.data,
                        "prev_hash": block.prev_hash,
                        "hash": block.hash,
                    })
                })
                .collect();

            // Filter by contains
            if let Some(substr) = contains {
                let lower = substr.to_ascii_lowercase();
                blocks.retain(|b| {
                    b.pointer("/data/content")
                        .and_then(Value::as_str)
                        .map(|c| c.to_ascii_lowercase().contains(&lower))
                        .unwrap_or(false)
                });
            }

            // Filter by tag
            if let Some(tag) = tag_filter {
                let lower = tag.to_ascii_lowercase();
                blocks.retain(|b| {
                    b.pointer("/data/tags")
                        .and_then(Value::as_array)
                        .map(|tags| {
                            tags.iter().any(|t| {
                                t.as_str()
                                    .map(|s| s.to_ascii_lowercase() == lower)
                                    .unwrap_or(false)
                            })
                        })
                        .unwrap_or(false)
                });
            }

            let total = blocks.len();
            // Return last N blocks (most recent)
            if blocks.len() > limit {
                blocks = blocks.split_off(blocks.len() - limit);
            }

            let json = serde_json::json!({
                "chain": chain_name,
                "blocks": blocks,
                "total": total,
                "returned": blocks.len()
            });
            Ok((
                format!("chain_query: {} ({} blocks)", chain_name, total),
                build_wrapped_segment(
                    "tool_output",
                    &serde_json::to_string(&json).unwrap(),
                    None,
                    Some("memphis_chain_query"),
                ),
            ))
        }
        "memphis_chain_verify" => {
            let selected_chain = call.arguments.get("chain").and_then(Value::as_str);
            let chains_root = runtime.config.data_dir.join("chains");
            let chain_names = if let Some(chain_name) = selected_chain {
                validate_chain_name(chain_name)?;
                vec![chain_name.to_string()]
            } else {
                let mut names = fs::read_dir(&chains_root)
                    .map_err(|error| OperatorError::Io(error.to_string()))?
                    .filter_map(Result::ok)
                    .filter(|entry| entry.path().is_dir())
                    .filter_map(|entry| entry.file_name().into_string().ok())
                    .collect::<Vec<_>>();
                names.sort();
                names
            };

            let mut chains_checked = 0usize;
            let mut block_count = 0usize;
            for chain_name in &chain_names {
                validate_chain_name(chain_name)?;
                match read_chain_blocks(&chains_root.join(chain_name)) {
                    Ok(blocks) => {
                        chains_checked += 1;
                        block_count += blocks.len();
                    }
                    Err(error) => {
                        let result = json!({
                            "ok": false,
                            "chain": chain_name,
                            "chainsChecked": chains_checked,
                            "blockCount": block_count,
                            "error": error.to_string(),
                            "verifiedAt": Utc::now().to_rfc3339(),
                        });
                        return Ok((
                            format!("chain_verify: {} failed", chain_name),
                            build_wrapped_segment(
                                "tool_output",
                                &serde_json::to_string(&result).unwrap(),
                                None,
                                Some("memphis_chain_verify"),
                            ),
                        ));
                    }
                }
            }

            let result = json!({
                "ok": true,
                "chain": selected_chain,
                "chainsChecked": chains_checked,
                "blockCount": block_count,
                "verifiedAt": Utc::now().to_rfc3339(),
            });
            Ok((
                format!(
                    "chain_verify: ok ({} chains, {} blocks)",
                    chains_checked, block_count
                ),
                build_wrapped_segment(
                    "tool_output",
                    &serde_json::to_string(&result).unwrap(),
                    None,
                    Some("memphis_chain_verify"),
                ),
            ))
        }
        "memphis_decide" => {
            let title = call
                .arguments
                .get("title")
                .and_then(Value::as_str)
                .ok_or_else(|| {
                    OperatorError::Message("memphis_decide requires title".to_string())
                })?;
            let choice = call
                .arguments
                .get("choice")
                .and_then(Value::as_str)
                .ok_or_else(|| {
                    OperatorError::Message("memphis_decide requires choice".to_string())
                })?;
            let context = call
                .arguments
                .get("context")
                .and_then(Value::as_str)
                .unwrap_or("");

            let decision_id = format!("tui-{}", chrono::Utc::now().timestamp_millis());
            let timestamp = chrono::Utc::now().to_rfc3339();
            let content = format!(
                "Decision: {} | Choice: {} | Context: {}",
                title, choice, context
            );
            let append = append_generic_block(
                &runtime.config.data_dir,
                "decisions",
                json!({
                "type": "decision",
                "source": "operator-tui",
                "content": content,
                "tags": ["decision", "operator"],
                "timestamp": timestamp,
                "decisionId": decision_id,
                "title": title,
                "choice": choice,
                "context": context,
                }),
            )?;

            let json = serde_json::json!({
                "success": true,
                "decisionId": decision_id,
                "title": title,
                "choice": choice,
                "index": append.index,
                "hash": append.hash
            });
            Ok((
                format!("decided: {}", title),
                build_wrapped_segment(
                    "tool_output",
                    &serde_json::to_string(&json).unwrap(),
                    None,
                    Some("memphis_decide"),
                ),
            ))
        }
        other => Err(native_tool_denied(
            format!("unsupported native rust chat tool: {other}"),
            "unknown_tool",
            other,
            None,
            Some(max_tier),
            "none",
            "No manifest entry or executor declares this tool; verify the name against the tool manifest instead of retrying.".to_string(),
        )),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::telemetry::spans_file_path;
    use chrono::Utc;
    use serde_json::Value;
    use std::fs::read_to_string;

    fn runtime_for(root: &std::path::Path) -> OperatorRuntime {
        // These older execution/telemetry fixtures intentionally exercise
        // authorized synthetic exec and git, not implicit authorization.
        // Keep their permission store under the fixture, never cwd's DB.
        let runtime = policy_runtime(root);
        set_tool_policy(&runtime, "memphis_exec", "allow");
        set_tool_policy(&runtime, "memphis_git", "allow");
        runtime
    }

    fn temp_root(name: &str) -> std::path::PathBuf {
        let root = std::env::temp_dir().join(format!(
            "memphis-native-tool-telemetry-{name}-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(&root).expect("create temp root");
        root
    }

    fn policy_runtime(root: &std::path::Path) -> OperatorRuntime {
        let db_path = root.join("memphis.db");
        let config = crate::config::OperatorConfig::from_iter([
            ("HOME", "/tmp"),
            ("MEMPHIS_RUNTIME_ROOT", root.to_string_lossy().as_ref()),
            ("MEMPHIS_DATA_DIR", root.to_string_lossy().as_ref()),
            // Fixture-only: provider status must not query an installed model.
            ("OLLAMA_URL", "http://127.0.0.1:0"),
            (
                "DATABASE_URL",
                format!("file:{}", db_path.to_string_lossy()).as_str(),
            ),
        ]);
        OperatorRuntime { config }
    }

    fn create_tool_policy_store(runtime: &OperatorRuntime) -> rusqlite::Connection {
        let conn = crate::chat_session::open_sqlite_rw(&runtime.config.database_path)
            .expect("open runtime db");
        conn.execute_batch(
            "CREATE TABLE IF NOT EXISTS tool_permissions (
               tool_name TEXT PRIMARY KEY,
               policy TEXT NOT NULL,
               updated_at TEXT NOT NULL
             );",
        )
        .expect("create tool_permissions");
        conn
    }

    fn set_tool_policy(runtime: &OperatorRuntime, tool: &str, policy: &str) {
        let conn = create_tool_policy_store(runtime);
        conn.execute(
            "INSERT INTO tool_permissions (tool_name, policy, updated_at)
             VALUES (?1, ?2, ?3)
             ON CONFLICT(tool_name) DO UPDATE SET policy = excluded.policy",
            rusqlite::params![tool, policy, "2026-12-22T00:00:00Z"],
        )
        .expect("set tool policy");
    }

    fn fixture_manifest(mode: &str, rules: Value) -> Value {
        json!({
            "schemaVersion":1,"generatedAt":"2026-12-23T00:00:00Z",
            "identity":{"agentName":"fixture","ownerName":"fixture","runtimeMode":"test","createdAt":"2026-12-23T00:00:00Z"},
            "capabilities":{"tools":[],"chains":[],"channels":[],"providers":[],"rustBridge":false},
            "boundaries":{"tier0":{"auth":"none","scope":"local"},"tier1":{"auth":"token","scope":"local"},"tier2":{"auth":"passphrase","scope":"sensitive"}},
            "evolution":{"autoApproveReflections":false,"requirePassphraseForTier2":true,"snapshotBeforeEvolution":true},
            "mode":mode,"trustRules":rules
        })
    }

    fn write_policy_manifest(root: &std::path::Path, manifest: &Value) {
        let config = root.join("config");
        std::fs::create_dir_all(&config).unwrap();
        std::fs::write(config.join("soul-manifest.json"), manifest.to_string()).unwrap();
    }

    fn exec_marker_call(marker: &std::path::Path) -> ChatToolCall {
        ChatToolCall { id: "fixture-effect".into(), name: "memphis_exec".into(),
            arguments: json!({"command":format!("printf x > '{}'", marker.display())}) }
    }

    fn assert_native_gate(result: Result<(String, String), OperatorError>, expected_gate: &str) {
        match result.unwrap_err() {
            OperatorError::ToolDenied { gate, .. } => assert_eq!(gate, expected_gate),
            other => panic!("expected structured denial, got {other:?}"),
        }
    }

    #[test]
    fn native_policy_modes_and_first_match_follow_gateway_with_conditional_rule_fail_closed() {
        for (mode, expected) in [("full", [true,true,true]), ("quiet", [true,true,false]),
            ("balanced", [true,false,false]), ("paranoid", [false,false,false])] {
            let manifest = fixture_manifest(mode, json!([]));
            for (tier, allowed) in expected.into_iter().enumerate() {
                assert_eq!(matches!(native_manifest_policy(&manifest,None,"memphis_exec",tier as u8),NativeManifestPolicy::Allow),allowed);
            }
        }
        let rules = json!([
            {"tool":"*","autoApprove":false,"addedAt":"fixture"},
            {"tool":"memphis_exec","autoApprove":true,"addedAt":"fixture"}
        ]);
        assert!(matches!(native_manifest_policy(&fixture_manifest("full",rules),None,"memphis_exec",2),NativeManifestPolicy::Approval(_)));
        let allow = fixture_manifest("paranoid",json!([{"tool":"memphis_exec","autoApprove":true,"addedAt":"fixture"}]));
        assert_eq!(native_manifest_policy(&allow,None,"memphis_exec",2),NativeManifestPolicy::Allow);
        let conditional = fixture_manifest("full",json!([{"tool":"memphis_exec","autoApprove":true,"condition":{"scope":"fixture"},"addedAt":"fixture"}]));
        assert_eq!(native_manifest_policy(&conditional,None,"memphis_exec",2),NativeManifestPolicy::Approval("conditional trust rule is not evaluated natively"));
        let balanced = fixture_manifest("balanced",json!([]));
        assert_eq!(native_manifest_policy(&balanced,Some("full"),"memphis_exec",2),NativeManifestPolicy::Allow);
        assert!(matches!(native_manifest_policy(&balanced,Some("invalid"),"memphis_exec",2),NativeManifestPolicy::Approval(_)));
        assert_eq!(native_manifest_policy(&fixture_manifest("unknown",json!([])),None,"memphis_exec",2),NativeManifestPolicy::Invalid);
        let mut future = fixture_manifest("full",json!([])); future["schemaVersion"] = json!(2);
        assert_eq!(native_manifest_policy(&future,None,"memphis_exec",2),NativeManifestPolicy::Invalid);
        let corrupt = fixture_manifest("full",json!([{"tool":"memphis_exec","autoApprove":"yes","addedAt":"fixture"}]));
        assert_eq!(native_manifest_policy(&corrupt,None,"memphis_exec",2),NativeManifestPolicy::Invalid);
    }

    #[test]
    fn missing_native_policy_store_never_grants_privileged_execution() {
        let root = temp_root("policy-missing-store");
        let runtime = policy_runtime(&root);
        let marker = root.join("must-not-exist");
        let call = exec_marker_call(&marker);
        assert_native_gate(execute_native_tool(&runtime,&call,2), "approval_required");
        // Even a valid full/allow manifest cannot replace a missing higher-
        // priority explicit store, which could have held a tool denial.
        write_policy_manifest(&root,&fixture_manifest("full",json!([])));
        assert_native_gate(execute_native_tool(&runtime,&call,2), "policy_denied");
        assert!(!marker.exists());
        let db = crate::chat_session::open_sqlite_rw(&runtime.config.database_path).unwrap();
        db.execute_batch("CREATE TABLE fixture_unrelated (value TEXT)").unwrap();
        drop(db);
        assert_native_gate(execute_native_tool(&runtime,&call,2), "policy_denied");
        assert!(!marker.exists());
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn intact_policy_store_applies_persisted_mode_and_refreshes_policy_before_each_call() {
        let root = temp_root("policy-mode-refresh");
        let runtime = policy_runtime(&root);
        drop(create_tool_policy_store(&runtime));
        let marker = root.join("must-not-exist");
        let exec = exec_marker_call(&marker);
        write_policy_manifest(&root,&fixture_manifest("balanced",json!([])));
        assert_native_gate(execute_native_tool(&runtime,&exec,2), "approval_required");
        // Tier 0 read-only validation must remain reachable under balanced;
        // deliberately omit a required query so no model or storage read runs.
        let recall = ChatToolCall { id:"read-fixture".into(), name:"memphis_recall".into(), arguments:json!({}) };
        let result = execute_native_tool(&runtime,&recall,2);
        assert!(matches!(result,Err(OperatorError::Message(_))), "authorized read reaches known argument validation");
        write_policy_manifest(&root,&fixture_manifest("paranoid",json!([])));
        assert_native_gate(execute_native_tool(&runtime,&recall,2), "approval_required");
        write_policy_manifest(&root,&fixture_manifest("full",json!([{"tool":"memphis_exec","autoApprove":false,"addedAt":"fixture"}])));
        assert_native_gate(execute_native_tool(&runtime,&exec,2), "approval_required");
        assert!(!marker.exists());
        // A valid explicit operator grant still wins over lower-priority
        // mode/trust rules, and the next invocation rechecks the SQLite row.
        set_tool_policy(&runtime,"memphis_recall","allow");
        write_policy_manifest(&root,&fixture_manifest("paranoid",json!([])));
        assert!(matches!(execute_native_tool(&runtime,&recall,2),Err(OperatorError::Message(_))));
        set_tool_policy(&runtime,"memphis_recall","deny");
        assert_native_gate(execute_native_tool(&runtime,&recall,2),"policy_denied");
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn malformed_native_policy_state_fails_closed_without_tool_effects() {
        let root = temp_root("policy-corrupt-state");
        let runtime = policy_runtime(&root);
        let marker = root.join("must-not-exist");
        let call = exec_marker_call(&marker);
        drop(create_tool_policy_store(&runtime));
        write_policy_manifest(&root,&json!({"schemaVersion":1,"mode":"full"}));
        assert_native_gate(execute_native_tool(&runtime,&call,2), "policy_denied");
        write_policy_manifest(&root,&fixture_manifest("full",json!([])));
        let db = crate::chat_session::open_sqlite_rw(&runtime.config.database_path).unwrap();
        db.execute_batch("DROP TABLE tool_permissions; CREATE TABLE tool_permissions(tool_name TEXT,policy TEXT); INSERT INTO tool_permissions VALUES ('memphis_exec','allow'),('memphis_exec','deny');").unwrap();
        drop(db);
        assert_native_gate(execute_native_tool(&runtime,&call,2), "policy_denied");
        assert!(!marker.exists());
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn explicit_operator_policy_denies_native_tool_and_projects_structured_dto() {
        let root = temp_root("policy-deny");
        let runtime = policy_runtime(&root);
        set_tool_policy(&runtime, "memphis_recall", "deny");
        let call = ChatToolCall {
            id: "denied-call".to_string(),
            name: "memphis_recall".to_string(),
            arguments: json!({ "query": "hello" }),
        };

        let error = execute_native_tool(&runtime, &call, 2).unwrap_err();
        match &error {
            OperatorError::ToolDenied { gate, tool, surface, required_tier, .. } => {
                assert_eq!(gate, "policy_denied");
                assert_eq!(tool, "memphis_recall");
                assert_eq!(surface, "native");
                assert_eq!(*required_tier, Some(0));
            }
            other => panic!("expected ToolDenied, got {other:?}"),
        }
        assert!(error.to_string().contains("denied by operator policy"));

        let projected = crate::chat::project_tool_error(&error);
        assert_eq!(projected["code"], "TOOL_DENIED");
        assert_eq!(projected["gate"], "policy_denied");
        assert_eq!(projected["tool"], "memphis_recall");
        assert_eq!(projected["remedy"]["kind"], "operator_policy_change");
        assert!(!projected["remedy"]["hint"]
            .as_str()
            .unwrap_or("")
            .contains("raise"));
    }

    #[test]
    fn explicit_operator_policy_requires_approval_on_native_surface() {
        let root = temp_root("policy-approval");
        let runtime = policy_runtime(&root);
        set_tool_policy(&runtime, "memphis_recall", "require-approval");
        let call = ChatToolCall {
            id: "approval-call".to_string(),
            name: "memphis_recall".to_string(),
            arguments: json!({ "query": "hello" }),
        };

        let error = execute_native_tool(&runtime, &call, 2).unwrap_err();
        match &error {
            OperatorError::ToolDenied { gate, .. } => assert_eq!(gate, "approval_required"),
            other => panic!("expected ToolDenied, got {other:?}"),
        }
        let projected = crate::chat::project_tool_error(&error);
        assert_eq!(projected["gate"], "approval_required");
        assert_eq!(projected["remedy"]["kind"], "operator_approval");
    }

    #[test]
    fn unrecognized_explicit_policy_fails_closed() {
        let root = temp_root("policy-unknown");
        let runtime = policy_runtime(&root);
        set_tool_policy(&runtime, "memphis_recall", "future-policy");
        let call = ChatToolCall {
            id: "unknown-policy-call".to_string(),
            name: "memphis_recall".to_string(),
            arguments: json!({ "query": "hello" }),
        };

        let error = execute_native_tool(&runtime, &call, 2).unwrap_err();
        match &error {
            OperatorError::ToolDenied { gate, .. } => assert_eq!(gate, "policy_denied"),
            other => panic!("expected ToolDenied, got {other:?}"),
        }
        assert!(error.to_string().contains("unrecognized operator policy"));
    }

    #[test]
    fn exec_handles_multibyte_output_at_limit_and_reports_real_exit() {
        let root = temp_root("utf8-exit");
        let runtime = runtime_for(&root);
        let command = format!("printf '%s' '{}ż'; exit 7", "a".repeat(31_999));
        let call = ChatToolCall {
            id: "call-utf8".into(),
            name: "memphis_exec".into(),
            arguments: json!({ "command": command }),
        };
        let (display, payload) = execute_native_tool(&runtime, &call, 2).unwrap();
        assert_eq!(display, "exit=7");
        assert!(native_tool_result_failed(&call.name, &payload));
        let span: Value = serde_json::from_str(
            read_to_string(spans_file_path(runtime.config(), Utc::now())).unwrap().trim(),
        ).unwrap();
        assert_eq!(span["attrs"]["tool.output.shape"], "inconclusive");
        let body = payload.split_once('\n').unwrap().1.rsplit_once("\n</tool_output>").unwrap().0;
        let json: Value = serde_json::from_str(body).unwrap();
        assert_eq!(json["exitCode"], 7);
        assert_eq!(json["stdout"].as_str().unwrap().len(), 31_999);
        assert_eq!(json["truncated"], true);
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn structured_tool_outcomes_distinguish_inconclusive_and_failures() {
        let wrap = |value: Value| build_wrapped_segment("tool_output", &value.to_string(), None, Some("memphis_exec"));
        assert_eq!(native_tool_result_shape(&wrap(json!({"exitCode": 0}))), "success");
        assert_eq!(native_tool_result_shape(&wrap(json!({"exitCode": 7, "stderr": ""}))), "inconclusive");
        assert_eq!(native_tool_result_shape(&wrap(json!({"exitCode": 7, "stderr": "failed"}))), "error");
        assert_eq!(native_tool_result_shape(&wrap(json!({"success": false}))), "error");
        assert_eq!(native_tool_result_shape(&wrap(json!({"exitCode": 127, "stderr": ""}))), "error");
        assert!(native_tool_result_failed("unknown", "not an envelope"));
    }

    #[test]
    fn git_refuses_mutating_forms_before_spawning() {
        let root = temp_root("git-read-only");
        let runtime = runtime_for(&root);
        for arguments in [
            json!({"subcommand": "branch", "args": ["-D", "protected"]}),
            json!({"subcommand": "tag", "args": ["-d", "protected"]}),
            json!({"subcommand": "remote", "args": ["add", "x", "example"]}),
            json!({"subcommand": "diff", "args": ["--output=side-effect"]}),
            json!({"subcommand": "show", "args": ["-o", "side-effect"]}),
            json!({"subcommand": "diff", "args": ["--ext-diff"]}),
        ] {
            let call = ChatToolCall { id: "git".into(), name: "memphis_git".into(), arguments };
            assert!(execute_native_tool(&runtime, &call, 2).is_err());
        }
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn exec_timeout_reports_unknown_after_a_real_effect() {
        let root = temp_root("timeout");
        let marker = root.join("effect");
        let command = format!("printf x > '{}'; sleep 3", marker.display());
        let result = run_bounded_exec(&command, 150, None);
        assert!(matches!(result, Err(OperatorError::ToolOutcomeUnknown(_))));
        assert_eq!(std::fs::read_to_string(&marker).unwrap(), "x");
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn exec_drains_large_output_without_storing_it_all() {
        let output = run_bounded_exec("head -c 200000 /dev/zero", 3_000, None).unwrap();
        assert_eq!(output.exit_code, 0);
        assert!(output.truncated);
        assert!(output.stdout.len() <= 32_001);
    }

    #[test]
    fn a_native_tool_call_writes_a_tool_call_span() {
        let root = temp_root("ok");
        let runtime = runtime_for(&root);
        let call = ChatToolCall {
            id: "call-native-1".to_string(),
            name: "memphis_journal".to_string(),
            arguments: json!({ "content": "native telemetry probe" }),
        };

        // The call may fail for reasons unrelated to telemetry (no chain
        // dir in this fixture) — the span must exist either way.
        let _ = execute_native_tool(&runtime, &call, 2);

        let path = spans_file_path(runtime.config(), Utc::now());
        assert!(
            path.exists(),
            "native tool call must write a span at {}",
            path.display()
        );
        let content = read_to_string(&path).unwrap();
        let parsed: Value = serde_json::from_str(content.trim()).expect("span line must be JSON");
        assert_eq!(parsed["name"], "tool.call");
        assert_eq!(parsed["attrs"]["tool.name"], "memphis_journal");
        assert_eq!(parsed["attrs"]["tool.id"], "call-native-1");
        assert!(parsed["status"].is_string());
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn a_refused_tool_call_is_recorded_as_an_error() {
        let root = temp_root("err");
        let runtime = runtime_for(&root);
        let call = ChatToolCall {
            id: "call-native-2".to_string(),
            name: "memphis_journal".to_string(),
            arguments: json!({}),
        };

        let result = execute_native_tool(&runtime, &call, 2);
        assert!(result.is_err(), "missing content must be refused");

        let path = spans_file_path(runtime.config(), Utc::now());
        let content = read_to_string(&path).unwrap();
        let parsed: Value = serde_json::from_str(content.trim()).unwrap();
        assert_eq!(parsed["name"], "tool.call");
        assert_eq!(parsed["status"], "error");
        assert_eq!(parsed["attrs"]["tool.output.shape"], "error");
        assert!(parsed["errorMessage"].is_string());
        let _ = std::fs::remove_dir_all(&root);
    }
}
