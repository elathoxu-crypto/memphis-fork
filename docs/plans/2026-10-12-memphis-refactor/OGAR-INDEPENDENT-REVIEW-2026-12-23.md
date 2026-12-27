# Ogar — independent source review, S1–S3 (2026-12-23)

**Reviewed revision:** `7a5f7512` (`feat/native-brave-search`), Omarchy checkout.
**Scope:** static, read-only inspection of S1–S3 source and existing test cases against SPRINTS.md, VALIDATION.md, ARCHITECTURE.md and EXECUTION.md. Not a runtime verification, penetration test, independent execution of tests, or assertion that a live credential has been exposed. No production configuration, vault material, networking, or test data was accessed. The working tree contained pre-existing S4 changes, which were left untouched. All source-line references are to the reviewed checkout at the time of this review and may drift as code is changed.

The S2 and S3 changes are real, and the previous execution record documents local tests and self-review. Those are valuable, but they do not establish full acceptance. The following gaps should be verified and resolved using isolated, synthetic fixtures before marking V03/V05/V07 accepted.

## P0 / high — S2/V05: revocation can be stale across running processes

- `src/security/tier3-session.ts:72–113, 115–117, 346–360, 405–413`: the persistence envelope is loaded at module initialization; the active-grant check compares against the process-local epoch; revoke-all updates the process-local map and epoch and persists them. There is no shared-state check on the authorization hot path.
- `src/security/tier3-session-persistence.ts:249–311`: persistence writes the whole map and epoch to a JSON temp file and renames it. Writes are not serialized as read/modify/write transactions and the method does not propagate write failures. A stale writer can replace a newer persisted epoch; an unsuccessful revoke write can leave the prior disk grant intact.
- Existing `tests/unit/tier3-session-persistence.test.ts:482–541` explicitly reloads the module _after_ revocation. This validates fresh load behavior, not two already-running independent processes, concurrent mutation, or failed persistence.
- Impact/assumptions: if multiple runtime processes share the grant store, a process holding an already-hydrated valid grant may continue to authorize it after revocation elsewhere; later writes from that process may overwrite newer state. This is a source-derived risk, not a demonstrated exploit against a deployed host.
- Proposed regression: use a temporary MEMPHIS_HOME and synthetic grant; start two isolated processes and ensure both observe the same initial grant. Revoke in one, assert denial in the already-running other, including scoped revoke and global epoch. Race a stale writer with revocation, restart, and assert no grant resurrection. Inject a fixture persistence failure and require a truthful revocation result and fail-closed authorization.
- Remediation: authoritative cross-process store (transactional and monotonic revocation state), refresh/validate shared state immediately before privileged execution, fail closed for unavailable/corrupt authorization state, and serialize updates. Keep the grant scoped to the transport-owned subject, session and capability. Review a safe migration and rollback.

## P0 / high — S2/V05: native policy is not the same as TS/MCP policy

- `crates/memphis-operator/src/chat_tool_executor.rs:266–288, 313–393`: native checks catalog tier and an explicit SQLite row. Missing DB/table/row resolves to no explicit policy, which is treated as allow. Unknown policy and other query errors deny, which is an improvement.
- `crates/memphis-operator/src/chat_tool_catalog.rs:373–379`: native max tier derives from an environment variable, default 2.
- `src/gateway/authorization.ts:36–48, 67–100`: TypeScript resolves explicit SQLite override, then soul manifest trust rules, then quiet/balanced/paranoid/full mode and tier defaults. A missing explicit row does not automatically mean allow.
- Impact/assumptions: where native and TS surfaces are expected to share one operator policy, a native tool within its tier ceiling can run while the equivalent TS action requires approval; an explicit surface exception would need to be deliberate and independently tested.
- Proposed regression: use one isolated policy DB and manifest fixture, cover no explicit row under paranoid/balanced/quiet modes, trust-rule require-approval, explicit deny, unknown policy, unavailable DB, missing table, and authorized allow. Compare native, TS and MCP decisions by structured reason and ensure denied execution has no side effect. Do not remove deliberately restrictive per-surface exceptions.
- Remediation: shared authoritative policy decision contract, including mode and trust-rule semantics, with fail-closed behavior on unavailable policy state. Recheck at execution time, not just tool catalog construction.

## P0 / high — S2/V05: MCP handler snapshots policy at registration

- `src/mcp/server.ts:149–168, 317–347, 435–453, 910–989`: registration calculates and supplies a policy value; scoped gate closes over that value and executes immediately for an allow policy. The handler itself does not consult the current policy.
- Impact/assumptions: if operator policies may be changed while an MCP instance remains alive, tightening allow to deny or require-approval need not affect already registered handlers. Restarting may update the catalog, but is not proof of revocation semantics.
- Proposed regression: construct a fixture MCP server with allow, invoke a synthetic harmless tool, change the fixture policy to deny and require-approval while the instance remains alive, then require denial or a new scoped approval. Test preexisting unconsumed approvals after policy change.
- Remediation: evaluate current policy from the authoritative store before invocation and scope/expire any approvals to the current grant/policy generation. Catalog discovery may retain conservative filtering; execution must independently enforce the policy.

## P1 / high pending policy definition — S2/S3: logout and HTTP parity

- A source search in `src/` found `revokeAllTier3Sessions` (`src/security/tier3-session.ts:405`) and `clearSessionAuth` (`src/infra/auth/operator-gate.ts:121`) definitions, but no production caller of either in that tree. Scoped revocation is wired into TUI (`src/infra/tui-host/commands.ts:841,872`) and Telegram (`src/gateway/channels/telegram-tier-session.ts:113,133,144,194`). Unit tests call global revoke/logout helpers, but this does not establish a reachable operator-wide logout flow.
- `src/infra/http/auth-policy.ts:15–17` declares bearer authentication for diagnostic endpoints. `src/infra/http/routes/provider-diagnostics.ts:45–83` validates the provider name and calls the diagnostic directly. There is no local resolution of the equivalent tool policy; `src/gateway/tool-registry/runtime-health.ts:165` registers the remote generation probe as tier 2. The distinction matters if the bearer is intended to authorize connection, not blanket permission for cost-bearing tools.
- Proposed regressions: verify a supported operator logout path actually revokes existing scoped authorization across surfaces; exercise remote probe with an authorized API token but fixture tool policy deny/require-approval and a mock transport, asserting no request if the common policy applies. If HTTP intentionally has a separate operator authority, document the exception explicitly and test it.
- Remediation: expose supported revocation/logout behavior through the appropriate authorized operator control; define common or deliberately stricter per-surface authorization policy for diagnostic routes, including cost-bearing actions.

## P1 / high potential information exposure — S1.7/V03: legacy raw error paths

- `src/providers/runtime.ts:139–155` returns the caught provider's raw error message in health DTOs.
- `src/providers/shared-llm/client.ts:26–42` and `src/providers/decentralized-llm/client.ts:26–40` similarly return raw thrown messages in health results.
- `src/modules/orchestration/service.ts:706–748` spreads fulfilled health results or returns raw rejection messages. That health list is returned by `src/infra/http/routes/health-metrics.ts:41–44`, consumed by `src/infra/http/routes/status.ts:29–35`, and used by CLI and gateway surfaces.
- `src/infra/cli/index.ts:149–171` logs raw messages (and in debug mode the stack) from global exception handlers, and `src/infra/cli/chat-turn.ts:76–82` puts a raw caught message into the returned output.
- Impact/assumptions: an exception containing a secret-bearing nested message can reach these transport outputs unless sanitized earlier. This finding identifies open projection paths; it is **not** evidence that any actual secret occurred in logs or outputs.
- Proposed regression: inject unique synthetic sentinel text in provider exceptions, nested cause, adapter rejection and global CLI exception; assert that results, stderr, exported status, and safe audit records contain no sentinel, derived fragment, length or plaintext hash. Use a fixture environment and mock provider only. Verify each supported debug/error mode.
- Remediation: translate failures at the boundary into fixed diagnostic codes and controlled public descriptions. Never print raw provider error payloads or stack by default. Separate protected internal evidence from user/model-visible DTOs and apply the same safe projection to all surfaces. S1.7 is still unchecked in SPRINTS.md.

## P1 / medium-high — S3/V07: response bound is applied after unbounded read

- `src/providers/diagnostics.ts:343–367`: non-MiniMax response handling rejects a sufficiently large advertised Content-Length, but calls `await response.text()` before checking actual character count. Chunked responses, omitted/incorrect Content-Length or decompression can allocate a much larger body first. Rejecting after allocation does not enforce a memory bound. MiniMax uses a separate adapter and was not verified for this specific path.
- Impact/assumptions: configured endpoint or compromised upstream can cause resource exhaustion during a nominally bounded diagnostic.
- Proposed regression: mocked streamed response / local fixture server with omitted Content-Length, over-limit chunks, and misleading advertised length. Assert that reading stops at the byte limit, stream is cancelled, no raw body is surfaced, and timeout still aborts. Include small valid body and malformed JSON cases.
- Remediation: consume bytes incrementally with strict cumulative bound, cancel body immediately when exceeding it, parse only bounded content; verify existing MiniMax path separately.

## P1 / medium — S3/V07: caller cancellation is not wired across all surfaces

- `src/providers/diagnostics.ts:605–740` supports a caller signal and a bounded deadline.
- `src/infra/tui-host/commands.ts:199–201` forwards `context.signal`.
- `src/infra/http/routes/provider-diagnostics.ts:69,82`, `src/mcp/server.ts:954,981`, and `src/gateway/tool-executor/domains/runtime-health-tools.ts:129,149` pass an empty options object and therefore do not pass through caller cancellation. The in-process runtime already has an AbortSignal available via `src/gateway/tool-runtime.ts:24` and `src/gateway/tool-executor.ts:297`.
- `tests/unit/provider-diagnostics.test.ts:336–386` exercises direct-call cancellation and timeout, not these transport paths.
- Impact/assumptions: a cancelled user turn, disconnected HTTP request or cancelled MCP request can leave the paid probe active up to its deadline. Exact network billing behavior is not established by static review.
- Proposed regression: use a cancellable stalled mock provider on each transport, trigger the transport's cancellation/disconnect, assert immediate abort and correct terminal outcome/audit record; no provider call when pre-cancelled; consistent quota semantics.
- Remediation: propagate transport-owned cancellation through the common API, preserving deadline and fixed outcomes.

## P2 / coverage — S3: diagnostic provider scope remains partial

- `src/providers/diagnostic-contract.ts:10–15` includes only MiniMax, Anthropic, DeepSeek and GLM; `src/providers/diagnostics.ts:67–100` has the corresponding request policy. `src/providers/runtime.ts:100–118` includes OpenAI and additional local/decentralized adapters.
- `EXECUTION.md:25–27` documents the four implemented adapters. This is honest scoped work, not universal provider coverage.
- Proposed tests: verify unsupported diagnostics truthfully report unavailable capability without accessing a configured credential or attempting network; expand only through intentionally supported provider contracts with synthetic tests. Never conflate ChatGPT subscription authentication with paid API credentials.
- No live provider calls were made by the reviewer.

## Recommended sequence and acceptance

1. Preserve S4 work in progress. Do not mix the above fixes into an overlapping S4 diff without coordination.
2. Prioritize S2 revocation integrity and cross-surface policy regressions (P0), then boundary-safe S1.7 projections (V03), then S3 V07 response bounds and transport cancellation. Document the expected provider and HTTP policy scope explicitly.
3. Obtain reproducible isolated acceptance results for each modified path, including real CLI/HTTP/MCP/native entrypoints as appropriate, and record exact revisions, fixture commands and outcomes in EXECUTION.md / VALIDATION.md when the implementation owner is ready. Test live acceptance separately only when explicitly authorized.
4. Do not mark the entire S1–S3 sequence complete solely on the earlier self-review or these static findings. This file is independent source review, not runtime confirmation.
