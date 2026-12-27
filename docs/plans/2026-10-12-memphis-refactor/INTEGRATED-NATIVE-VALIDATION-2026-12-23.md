# Integrated native regression gate — 2026-12-23

This gate checks the current, mixed-worktree Rust operator sources after the independent context, offline route, provider metadata, and S2 policy changes. It is not a full native acceptance suite, a production installation, or evidence that a real model is available. The gate did not change production code, runtime files, credentials, actual conversation state, or services. No live model or paid request was made.

## Result

**78/78 distinct selected tests passed**, no failures or ignored tests:

- **66** non-network tests (3.81 s): complete `chat_prompt`, `chat_context_guard`, `chat_tool_executor`, `provider_breaker`, and `openai_codex` unit test modules; native greeting, canonical tool prompt and route-eligibility tests; selected provider capability/context/serialization regressions.
- **12** mock-loopback tests (5.70 s): four native alternate-route tests, four native tool/session failure/continuity tests, and four Ollama context/transport/terminal-response tests. These use exact synthetic model/bridge/HTTP fixtures and short-lived local listeners. No installed model, running Ollama service or authenticated subscription is needed.
- Each test name was counted once across the two logs. There are 363 total tests in the compiled unit binary, so 285 other tests were intentionally not executed. The separately reported 297 and 351 filtered counts must not be added or mistaken for unique tests.

A one-worker, offline, locked test compilation succeeded with the existing isolated `/tmp/ogar-s6-target` (12 compiler warnings, no errors; no warnings addressed). SHA-256 snapshots of the eight touched native sources (`chat.rs`, `chat_context_guard.rs`, `chat_prompt.rs`, `chat_tool_executor.rs`, `openai_codex.rs`, `provider.rs`, `provider_breaker.rs`, `runtime.rs`) matched before and after the gate. Scoped `git diff --check` was clean.

## Reproduction

Run in the Memphis checkout. Use the disposable test target and temporary runtime and HOME rather than the real operator home, and one test thread. The binary path below was printed by the successful build, and the suffix may change after future updates.

```sh
CARGO_TARGET_DIR=/tmp/ogar-s6-target CARGO_INCREMENTAL=0 \
 CARGO_PROFILE_TEST_DEBUG=0 CARGO_BUILD_JOBS=1 \
 cargo test --locked --offline -p memphis-operator --lib --no-run

D=$(mktemp -d /tmp/ogar-integrated-native-fixture.XXXXXX)
mkdir -p "$D/home" "$D/tmp" "$D/data"
BIN=/tmp/ogar-s6-target/debug/deps/memphis_operator-fe0b6e7ad0771efe
# Exact minimal PATH used on the Omarchy development machine; adapt the
# Node directory to a locally installed Node 22 if needed.
P=/home/memphis/.local/share/mise/installs/node/22/bin:/usr/bin:/bin

env -i HOME="$D/home" TMPDIR="$D/tmp" PATH="$P" \
 MEMPHIS_RUNTIME_ROOT="$D" MEMPHIS_DATA_DIR="$D/data" "$BIN" \
 chat_prompt::tests chat_context_guard::tests chat_tool_executor::tests \
 provider_breaker::tests openai_codex::tests \
 native_greeting_cost_fixture runtime_prompt_reports_native_tools_not_stale_manifest_tools \
 alternate_route_requires_typed_initial offline_route_requires_literal_loopback \
 provider::tests::resolve_openai_codex_without_vault_or_api_key \
 provider::tests::openai_codex_status provider::tests::minimax_m2_context_window \
 provider::tests::minimax_m3_context_window \
 provider::tests::ollama_serializes_tool_call_arguments_as_object \
 provider::tests::ollama_and_openai_agree_on_non_tool_messages \
 --test-threads=1
```

The second command requires an environment permitted to bind disposable literal `127.0.0.1` listeners; this was explicitly reviewed for the fixture-only invocation. All provider URLs and requests used by these tests are synthetic. Do not substitute real credentials, services or model providers.

```sh
env -i HOME="$D/home" TMPDIR="$D/tmp" PATH="$P" \
 MEMPHIS_RUNTIME_ROOT="$D" MEMPHIS_DATA_DIR="$D/data" "$BIN" \
 offline_preflight_credit_failure_uses_local_text_model_and_same_session \
 offline_preflight_signal_after_partial_output_never_switches_provider \
 offline_classified_codex_connection_failure_without_result_uses_local_model \
 offline_classified_connection_failure_after_partial_output_never_switches_provider \
 failed_web_read_is_returned_to_the_model_without_stranding_the_turn \
 earlier_interrupted_turn_does_not_block_a_safe_web_read \
 earlier_interrupted_turn_does_not_block_shell_effects \
 failed_checkpoint_keeps_the_tool_outcome_unknown \
 provider::tests::ollama_uses_configured_context_narrowed_by_installed_model_info \
 provider::tests::ollama_reports_unknown_installed_context_without_catalog_evidence \
 provider::tests::local_ollama_transport_refuses_generation_redirects_and_ambiguous_retry \
 provider::tests::ollama_stream_requires_an_untruncated_terminal_response \
 --test-threads=1

git diff --check -- crates/memphis-operator/src/{chat.rs,chat_context_guard.rs,chat_prompt.rs,chat_tool_executor.rs,openai_codex.rs,provider.rs,provider_breaker.rs,runtime.rs}
```

For this run, both command outputs were saved outside the checkout to `/tmp/ogar-integrated-native-nonnetwork.log` and `/tmp/ogar-integrated-native-loopback.log`. The exact test-name union was checked by extracting successful lines, sorting unique names and counting 78. No raw user records entered those logs.

## Remaining limits

- This is an integrated targeted unit gate, with in-process runtime integration fixtures, not a full crate/workspace test or full binary/TUI/CLI/MCP/HTTP integration acceptance. Untested legacy fixtures may still have real HOME/cwd/service assumptions; do not broaden them without an isolation review.
- Native policy denial/approval semantics and protected prompt/history behavior are covered at the tested boundaries, not complete V05/V12/V13 approval lifecycle, interruption/restart, PTY, cancellation or all-surface parity acceptance.
- A real local language model still needs independent verification. `qwen2.5:1.5b-instruct` download was ongoing during the gate; this gate does not certify local text quality, measured memory, real 4,096 context or degraded-route latency. No real cloud retry was made. Do not present synthetic loopback routing as a tested real network outage.
- No installation, runtime configuration adjustment, deployment, commit, push or live service restart occurred. Production acceptance remains a distinct gate after coordinated build/install and authorized synthetic local smoke.
