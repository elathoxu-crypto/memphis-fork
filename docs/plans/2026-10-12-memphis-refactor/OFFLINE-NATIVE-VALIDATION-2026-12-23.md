# Native offline fallback validation — 2026-12-23

## Scope and evidence

A bounded native Rust TUI slice implements switching from an unavailable configured remote provider to an explicitly configured local Ollama model. This document records **source-level and isolated test evidence**, not a deployment, a real offline inference, or acceptance of the whole repair/refactor plan. The actual local Qwen model download was still pending at this checkpoint. No production service, real user records, credentials, subscription account, live model, or actual external provider request was used for these tests. The test target was under `/tmp`, not the live/shared build output. Results cover the coordinated native changes in `crates/memphis-operator/src/{chat.rs,provider.rs,openai_codex.rs,runtime.rs,provider_breaker.rs}` and relevant S6 prompt/context regressions. TypeScript transport and gateway work is independently tracked; its tests are not included in the 29 counted here.

## Routing contract and safety constraints

Native `run_turn` may indicate an alternate route only during the first provider attempt, with exactly the original pending user message and no previous successful completion, model text, usage, stream statistics, truncation, tool-call/result, or in-flight operation evidence. If earlier recovery is unresolved, the outer turn does not switch routes even if the primary failure is otherwise eligible. Cancellation is not a fallback reason. The alternate route is at most once to **local Ollama**, never another paid provider, and only if a configured local model is installed and its positive context bound can be verified. No prior action is replayed. A normal primary response or noneligible error keeps existing behavior.

| Initial typed result                                                                                                                                                   | Eligible for a new local text-only route? | Evidence and limitation                                                                                                                                                                                                                                                                                                                                                    |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ProviderNetworkUnavailableBeforeRequest`                                                                                                                              | Yes, if no turn activity                  | Fresh pre-request HTTP DNS/connection/proxy failure; or the current request is blocked in cooldown by a network-classified circuit breaker.                                                                                                                                                                                                                                |
| `ProviderNoCreditsBeforeRequest`                                                                                                                                       | Yes, if no turn activity                  | Codex code `CODEX_NO_CREDITS_PREFLIGHT`, `safeForLocalFallback: true`, and no native text frame; bridge positively established depleted account credits before `turn/start`.                                                                                                                                                                                               |
| `ProviderNetworkUnavailableBeforeResult`                                                                                                                               | Yes, if no turn activity                  | Only exact Codex `CODEX_NETWORK_UNAVAILABLE_BEFORE_RESULT`, `safeForLocalFallback: true`, no native text frame; bridge structurally verified a null-status connection failure and complete turn items containing only user/empty, with no output/tool/usage activity. This is **not** evidence that the remote request was never started or billed. No paid retry is made. |
| Generic timeout, transport IO, HTTP status, unavailable model/authentication/protocol errors, generic disconnect, terminal non-preflight no-credit error, or cancelled | No                                        | The native route fails closed. It does not infer a safe replay from message strings or ambiguous upstream errors.                                                                                                                                                                                                                                                          |
| Any partial/usage/stream/tool/operation evidence, prior same-provider retry, or prior unsettled recovery                                                               | No                                        | Finish/interruption/checkpoint behavior stays authoritative; no alternate provider can replay ambiguous or started work.                                                                                                                                                                                                                                                   |

The native circuit breaker keeps whether its _opening/reopening_ cause was a positively classified network loss. A new request held during that specific cooldown can be classified as unsubmitted and routed to the local model. Generic opening causes and half-open probe contention cannot. Successful probes clear the network classification. `chat.rs` handles this typed admission failure through the same no-activity/initial-turn gate; it does not bypass the breaker or change its paid route policy.

The local candidate must use an explicit nonempty `OLLAMA_MODEL` and a literal HTTP loopback endpoint (`127.0.0.1` or `[::1]`, optional numeric nonzero port, no arbitrary host, userinfo, path, query, DNS fallback, or external route). The native Ollama generation and model-metadata transport is loopback-only for this path, without proxy or redirect. The configured local context limit is narrowed to the actual installed-model metadata; an unknown or lost bound refuses inference rather than assuming a large capacity. The local generation ceiling is clamped again and the guard recomputes serialized schema and generation reservations against the local model window. It does not inherit the remote context limit or remote model name.

The same session/checkpoint/user input and applicable working history are reused, with the local guard visibly trimming if needed. The compact offline system prompt retains the exact bounded local soul-memory projection and trailing risk/turn annotations, removes the remote tool-schema burden, and says that the route is offline and text-only; it must not claim live checks or invent evidence when missing context matters. The alternate route advertises **zero tools** and hard-rejects any unsolicited tool call from the local model before execution. Successful exchanges carry the actual provider/model, `degraded=true`, and an explicit degradation reason; an error on the local attempt is attributed to the actual local route rather than the primary. No new secret, fallback authentication token, or API billing path is introduced.

## Final isolated native results

**Full isolated crate compilation: PASS. 29/29 focused tests: PASS (25 non-network tests + 4 synthetic loopback integration tests).** Existing Rust compiler warnings were present but no compilation error. This was the final targeted run after introducing the typed network-before-result path and the network-only breaker-open cooldown handling. `git diff --check` was clean.

### 25 tests without network

- 7 prompt projection tests (including the stable transmitted prefix, memory omission/relevance, delimiter protection, exact standalone greeting and recovery retention).
- 12 context-guard tests (effective model/account window, schema/output reservation, opaque reasoning, protected current user message and tool pair, and accurate count-only attribution).
- 2 native prompt/runtime regression tests (no stale manifest tools; actual native local-fallback greeting fixture preserves durable history).
- 2 offline route tests (fixed typed cause only; no activity, retry, or tool state; literal loopback URL, compact exact projected memory and risk annotation, no remote schemas).
- 2 breaker tests (only a typed network-open cooldown allows the local route; generic cause/probe restrictions and clearing on a successful probe).

The standalone greeting regression still measured 6,563 **estimated** input tokens with the synthetic heavy-history fixture. This test remains separate from real model usage, and the next-turn cost is not locked as a floor. See `S6-CONTEXT-VALIDATION-2026-12-23.md` for the real aggregate-only memory/history benchmark and historical usage limitations.

### Four synthetic integration tests (only temporary loopback HTTP)

| Test                                                                                 | Result                                                                                                                     |
| ------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------- |
| `offline_preflight_credit_failure_uses_local_text_model_and_same_session`            | PASS: explicit no-credit preflight → local text-only mock, same session and user stored once.                              |
| `offline_preflight_signal_after_partial_output_never_switches_provider`              | PASS: partial cloud output followed by nominal preflight code does not invoke local generation.                            |
| `offline_classified_codex_connection_failure_without_result_uses_local_model`        | PASS: safely classified resultless connection failure → local mock; actual local provider/model and degraded flag visible. |
| `offline_classified_connection_failure_after_partial_output_never_switches_provider` | PASS: same nominal connection code following partial output cannot switch route.                                           |

The primary was a temporary fake Codex bridge process emitting the exact structured code and `safeForLocalFallback` flag; there was no Codex account sign-in or model call. The fallback was an ephemeral `127.0.0.1` listener simulating `/api/tags`, `/api/show` and `/api/chat` using synthetic model metadata and streamed test content, not the user's installed Ollama server. Tests asserted model `fixture-local:1b`, actual local context 2,048, output ceiling ≤128, no tools, unchanged current user and same session, one local generation only in eligible cases, and no local generation in partial-output cases. Production Ollama model/context/latency remains unmeasured. The default executor sandbox rejects even local listener creation (`Operation not permitted`); the four mock tests were run through the narrowly reviewed permission to bind a disposable loopback socket, not arbitrary external network or live service access.

## Exact reproducible commands

Run in the Memphis checkout, with a separate target directory; all test data are temporary fixtures. First compile the native test binary without network or executing all tests:

```sh
CARGO_TARGET_DIR=/tmp/ogar-s6-target CARGO_INCREMENTAL=0 \
  CARGO_PROFILE_TEST_DEBUG=0 CARGO_BUILD_JOBS=2 \
  cargo test --locked --offline -p memphis-operator --lib --no-run
```

The executable printed by this build was `/tmp/ogar-s6-target/debug/deps/memphis_operator-fe0b6e7ad0771efe`. Its suffix can change after a source/dependency update; use the actual executable printed by cargo. Run 25 focused tests with no real provider or network service:

```sh
/tmp/ogar-s6-target/debug/deps/memphis_operator-fe0b6e7ad0771efe \
  alternate_route_requires_typed_initial offline_route_requires_literal_loopback \
  chat_prompt::tests chat_context_guard::tests native_greeting_cost_fixture \
  runtime_prompt_reports_native_tools_not_stale_manifest_tools \
  native_admit_preserves_only_network_typed_open_cooldown \
  only_a_network_opening_cause_allows_cooldown_local_fallback --nocapture
```

Then use a test environment that allows **only the required temporary local loopback listener** (if a sandbox blocks bind, do not misreport a failed bind as a product defect or bypass protections). Execute:

```sh
/tmp/ogar-s6-target/debug/deps/memphis_operator-fe0b6e7ad0771efe \
  offline_preflight_credit_failure_uses_local_text_model_and_same_session \
  offline_preflight_signal_after_partial_output_never_switches_provider \
  offline_classified_codex_connection_failure_without_result_uses_local_model \
  offline_classified_connection_failure_after_partial_output_never_switches_provider \
  --nocapture --test-threads=1

git diff --check
```

## Before calling this operationally complete

1. Wait until the authorized local Qwen model download completes. Verify Ollama's installed-model metadata and local constrained context/output settings; do not make a cloud-model request to diagnose a local route. No actual model was invoked in the above tests.
2. Integrate/review all concurrent source slices, build native and the shared TS/Codex bridge together, and use the normal authorized install/restart procedure, preserving local data. The tests used an isolated build; they did not deploy or restart the live Memphis service.
3. Run a synthetic real-local-only smoke on the installed Ollama model, check text quality, actual local model selection, true context window and output count, and verify no cloud request or side effect. Then exercise the authenticated default provider's eligible failure path in a controlled fixture and observe the native TUI degraded provider/model indicator. An actual cloud request remains deferred while credits are unavailable; never simulate proof of a real outcome by reading user memory or making a paid retry.
4. Check restart/cooldown and cancellation/stream failure with a live local model under controlled conditions; if its metadata or output is not suitable, fail closed. Verify the same behavior on TS gateway independently. Keep ongoing long-history S6 retrieval/compaction and the remaining S1–S9 acceptance gates open. A passing mock does not certify local model installation, service availability, complete offline capability, or production acceptance.
