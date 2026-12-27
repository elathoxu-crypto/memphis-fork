# S6 context validation — 2026-12-23

## Scope and evidence level

This is dated, **local** evidence for a bounded S6.1/S6.5/S6.6 slice, not acceptance of all S6 or a claim that the current deployed binary contains the changes. The first large-context-turn concern was reported as roughly 60–70k input tokens. We found a concrete source in the persisted state: the old native prompt inserted the entire soul-memory JSON and the entire manifest on each turn, loaded up to 10,000 saved history rows and advertised all permitted tool schemas. The source change selects memory locally, retains relevant exact records and bounded operator preferences, reports omitted items, treats a strictly standalone greeting as a lightweight working-context request only if no recovery is pending, and accounts for schema and output reservation against the effective provider/account window. No persisted memory, history, credentials, permissions or production runtime were changed for this benchmark.

All measurements below are either **aggregates over real local state**, **recorded historical provider usage metadata**, or **isolated synthetic tests**; these categories must not be conflated. The account credits were exhausted, so no remote model request was made for this benchmark. No prompt, user text, tool output, session identifier, credential, vault record or raw memory record is included here.

## Real persisted state: local read-only snapshot on 2026-12-23

### Exact projection of actual soul memory

The configured `MEMPHIS_DATA_DIR/config/soul-memory.json` existed and was last modified 2026-12-21 at 15:04 UTC (16:04 CET). The file was processed **in the local helper process's memory**, not copied, printed, rewritten or supplied to a provider. The helper used the actual edited Rust `project_soul_memory` and `escape_prompt_json` implementation on a standalone greeting; the old segment is the same JSON value serialized compactly (`Value::to_string()`), as the previous native prompt did. The new segment is the escaped serialized projection. The character heuristic is `ceil(Unicode scalar count / 3)`, matching the native guard's estimate; it is not a model tokenizer or a billed-token count.

| Actual memory component                        | Previous full segment | Projected greeting segment |
| ---------------------------------------------- | --------------------: | -------------------------: |
| File bytes on disk (unchanged)                 |               171,441 |                    171,441 |
| Transmitted segment UTF-8 bytes                |               168,865 |                        531 |
| Transmitted segment Unicode scalar characters  |               162,495 |                        531 |
| Estimated tokens (characters / 3, rounded up)  |                54,165 |                        177 |
| Explicitly counted omitted items (not deleted) |                     — |                        346 |

The memory segment alone drops by **53,988 estimated tokens, 99.67%**. This strongly explains why a seemingly trivial first greeting could consume 60–70k tokens once the system prompt and tool schemas are included. The exact historical 60–70k report cannot be reconstructed from current memory alone: this file is a current snapshot, not the file contents as of an earlier turn.

### Persisted conversation history and recovery gate

Read the configured `DATABASE_URL` SQLite database via URI `mode=ro`, then `PRAGMA query_only=ON`. The database had its existing WAL and SHM files. Queries emitted only counts, dates and length aggregates, not raw records. There were 44 sessions with 11,524 saved message rows (2026-10-11 to 2026-12-22 UTC):

| Role      |  Rows | Content Unicode characters | Content UTF-8 bytes |
| --------- | ----: | -------------------------: | ------------------: |
| user      |   228 |                     37,058 |              37,752 |
| assistant | 4,869 |                    798,970 |             836,544 |
| tool      | 6,427 |                 14,722,577 |          14,883,812 |

Most stored content is tool evidence, not the operator's typed dialogue. The latest session (updated 2026-12-22 13:24:21 UTC) had 636 rows, 782,403 raw history characters including stored tool-call JSON and tool-result IDs, approximately **260,801** tokens before guard/deduplication (not the prior transmitted or billed size). Actual guard trimming, framing and provider tokenization differ. The next four recent sessions also had no unresolved recovery gates; their raw history estimates were 25,370, 90,532, 27,174 and 29,537 tokens respectively.

There were **zero** checkpoints in `running`/`interrupted` state and **zero** unreviewed operations in `started`/`unknown` state across this snapshot; the latest session specifically had zero of each. Thus the exact new greeting rule selects 0 of the latest session's 636 historical rows **only in working context**. No previous row is deleted or modified. If an incomplete checkpoint or unreviewed operation exists, this greeting shortcut does not apply; a substantive request also retains applicable history. The raw before-guard 260,801 estimate is not a claim that the previous provider sent 260,801 tokens.

Three prior standalone greeting records were found with an aggregate-only exact-match query: 2026-10-12 09:54:48 UTC (0 preceding rows); 2026-10-25 06:57:14 UTC (0 preceding rows); 2026-10-27 16:32:03 UTC (452 preceding rows, 531,001 raw characters, 177,001 estimated tokens before trimming). The first two distinguish a costly fresh conversation from accumulated history. There were no corresponding token counters in the retained telemetry within ±120 seconds of those records (the 2026-10-27 daily span file was absent). Do not attribute a historical provider usage record to one of these greetings without evidence.

### Historical provider usage metadata

16 retained daily span files contained 61 `provider.tokens.input`/`output`/`total` records (including local-fallback/unknown and real provider routes). The recorded input values span 0–272,734. The closest recorded OpenAI usage entries to 65k were 54,186 input and 77 output (2026-10-25 22:07:51 UTC, `gpt-6.1-sol-max`), and 54,183 input and 80 output (2026-10-25 22:07:32 UTC, `gpt-6.1-sol`). The latest recorded numeric provider usage was **84,797 input, 949 output, 85,746 total** on 2026-12-22 13:24:18 UTC, provider MiniMax, model `MiniMax-M3.1-Flash`. There were no retained numeric input counters in the 60–70k band. These are historical **recorded usage counters**; the old TypeScript `provider-adapter.ts` span omitted `usage.estimated`, so these records alone do not prove billed tokens or permit distinguishing a provider response's usage from a fallback estimate. No new remote request was used.

## Synthetic code/test evidence (separate from real snapshot)

- Isolated native crate build and 21 focused Rust tests passed (7 prompt, 12 context guard, 2 runtime). The `OperatorRuntime.chat` test used a temporary SQLite session with a synthetic 180k-character historical message, a synthetic memory document and local-fallback (no paid model). Standalone greeting estimated input (system + latest user + tool schemas) was **6,563**; the next substantive turn's historical estimate was 60,098, recorded only as diagnostic, not as a required cost floor. The original memory bytes and historical instruction remained unchanged. The guard tests protect the current user request and active tool-call/result pairs, count schema and generation reservations, preserve opaque reasoning context or refuse an oversized request, and enforce the smaller known model/account window.
- Pure Rust projection fixture: 303,067 → 249 memory bytes; exact preferences retained, irrelevant entries explicitly omitted, unchanged source. Escapes data delimiters. Manifest projection excludes `evolution.passphraseHash` and duplicated policy. Stable-prefix regression: transient `generatedAt`, generated default identity creation date and trust-rule `addedAt` no longer perturb the transmitted static view, while actual rule order, approval fields and date conditions such as expiry remain intact. Persisted chronology and runtime truth are unchanged; cache benefit is plausible but unmeasured.
- TypeScript `tests/unit/soul-boot.test.ts`: 14/14 passed on isolated data. Same bounded memory projection, relevance and continuation selection, explicit omitted preference count plus instruction to recover constraints, delimiter escaping and preservation of original state. Current input is wired to the projection by the TS context runtime changes.
- Counts-only native telemetry records `prompt.soul_projection`, `prompt.context` and `prompt.provider_usage`; estimates are labelled separately from provider-reported usage. No prompt text is recorded by these spans.

## Reproduction method, without printing private content

1. Resolve the real configured `DATABASE_URL` and `MEMPHIS_DATA_DIR` from the operator configuration without outputting other configuration values. Verify that the SQLite WAL/SHM already exist if applicable. Use a read-only URI and `query_only=ON` with Python's sqlite3, e.g. for aggregate history:

   ```python
   from pathlib import Path
   import sqlite3
   db = Path('/absolute/configured/path/to/memphis.db')  # choose the actual local path
   with sqlite3.connect(db.as_uri() + '?mode=ro', uri=True) as c:
       c.execute('PRAGMA query_only=ON')
       print(c.execute('SELECT role, count(*), sum(length(content)), sum(length(cast(content AS blob))) FROM operator_chat_messages GROUP BY role ORDER BY role').fetchall())
       # Only output aggregates, not session IDs or record contents:
       for date, rows, chars, incomplete, unsettled in c.execute("""
           SELECT s.updated_at,
             (SELECT count(*) FROM operator_chat_messages m WHERE m.session_id=s.id),
             (SELECT coalesce(sum(length(content)+coalesce(length(tool_calls_json),0)+coalesce(length(tool_call_id),0)),0) FROM operator_chat_messages m WHERE m.session_id=s.id),
             (SELECT count(*) FROM operator_turn_checkpoints ch WHERE ch.session_id=s.id AND ch.status IN ('running','interrupted')),
             (SELECT count(*) FROM operator_tool_operations op WHERE op.session_id=s.id AND op.status IN ('started','unknown') AND op.reviewed_at IS NULL)
           FROM sessions s ORDER BY s.updated_at DESC LIMIT 5
       """):
           print(date, rows, chars, (chars+2)//3, incomplete, unsettled)
   ```

   For real soul-memory measurement, compile a temporary source-only harness with `rustc --edition 2021` against the actual projection implementations from `crates/memphis-operator/src/chat_prompt.rs` and dependencies (stub the runtime/telemetry entry points; do not instantiate Memphis). Locally parse the configured `MEMPHIS_DATA_DIR/config/soul-memory.json` into `serde_json::Value`, evaluate `value.to_string()` and `escape_prompt_json(&project_soul_memory(&value, <standalone greeting>))`, and output only `.len()`, `.chars().count()`, rounded character estimates and the aggregate sum of `omittedItems`. Do not copy the JSON to the harness directory, output field values, or run the real runtime. Historical telemetry counters can be aggregated by parsing local `spans-*.jsonl` and selecting only timestamp, provider/model, numeric usage attributes and presence of the estimate marker. Never emit raw span JSON.

2. Isolated native test build, without shared target or network:

   ```sh
   CARGO_TARGET_DIR=/tmp/ogar-s6-target CARGO_INCREMENTAL=0 \
     CARGO_PROFILE_TEST_DEBUG=0 CARGO_BUILD_JOBS=2 \
     cargo test --locked --offline -p memphis-operator --lib --no-run
   # Run the test executable named in cargo's output:
   /tmp/ogar-s6-target/debug/deps/<memphis_operator_test_binary> \
     chat_prompt::tests chat_context_guard::tests native_greeting_cost_fixture \
     runtime_prompt_reports_native_tools_not_stale_manifest_tools --nocapture
   ```

3. Isolated TypeScript test:

   ```sh
   MEMPHIS_DATA_DIR=/tmp/ogar-s6-vitest-isolated \
     node_modules/.bin/vitest run tests/unit/soul-boot.test.ts --no-cache --maxWorkers 1
   git diff --check
   ```

## Remaining S6 work and validation limits

1. Do not equate reducing greeting requests with acceptance of ongoing long tasks. Current substantive-turn history can still be very large. Implement lossless deduplication before context trimming without leaving dangling references; add bounded old read-result retrieval by exact durable identity, preserve user constraints, pending tool pairs and operation checkpoints, and only then compact working history. This should lower long-task costs rather than locking in the synthetic 60k diagnostic.
2. Reduce the remaining large TS static prompt and overlapping retrieval/cognitive/session fragments only with shared Rust/TS fixtures and audit/authorization parity; do not discard operator instructions or consent records just to save tokens.
3. Correlate projection counts with actual provider tokens, including cache/read/write units where supplied, and the same request's provider/account window. Existing historic spans lack `estimated`. Verify native and TS through the chosen inexpensive authenticated model only when account usage permits and the new sources have been built and installed; do not infer actual billed savings from the character heuristic.
4. Complete S6 V12/V13 continuity, interruption/restart, PTY, cancellation and authorization fixtures plus independent review. Historical first-turn evidence is incomplete; the actual current memory projection confirms one root cause, not complete characterization of every past request.
