# Native offline low-temperature follow-up — 2026-12-23

**Scope:** one small native local-fallback tuning change and one real model rerun after the earlier exact Polish greeting miss. This is not a production deployment, full quality benchmark, or replacement of the primary cloud sampling settings.

In `crates/memphis-operator/src/chat.rs`, `local_ollama_fallback_options` now explicitly sets the cloned _local text-only offline_ request's temperature to 0.0. The primary cloud option construction remains 0.7, and direct non-fallback Ollama behavior is not changed. The safety gate, loopback-only eligibility, compact prompt, same-session history, context reserve, output cap, no tools and fail-closed partial-result policy are unchanged. Lower sampling temperature is a conservative tuning choice for the small model; do not infer deterministic identical output on all hardware or causation from one observation.

## Fixture validation

**6/6 PASS**, with exact local request assertion `payload["options"]["temperature"].as_f64() == Some(0.0)` in both eligible preflight and pre-result connection failure fixtures. Ineligible partial output still never falls back, route typing and exact memory projection retained.

```sh
CARGO_TARGET_DIR=/tmp/ogar-s6-target CARGO_INCREMENTAL=0 \
 CARGO_PROFILE_TEST_DEBUG=0 CARGO_BUILD_JOBS=1 \
 cargo test --locked --offline -p memphis-operator --lib --no-run

D=$(mktemp -d /tmp/ogar-qwen-native-temp-fixture.XXXXXX)
mkdir -p "$D/home" "$D/tmp" "$D/data"
env -i HOME="$D/home" TMPDIR="$D/tmp" \
 PATH=/home/memphis/.local/share/mise/installs/node/22/bin:/usr/bin:/bin \
 MEMPHIS_RUNTIME_ROOT="$D" MEMPHIS_DATA_DIR="$D/data" \
 /tmp/ogar-s6-target/debug/deps/memphis_operator-fe0b6e7ad0771efe \
 offline_preflight_credit_failure_uses_local_text_model_and_same_session \
 offline_preflight_signal_after_partial_output_never_switches_provider \
 offline_classified_codex_connection_failure_without_result_uses_local_model \
 offline_classified_connection_failure_after_partial_output_never_switches_provider \
 alternate_route_requires_typed_initial offline_route_requires_literal_loopback \
 --test-threads=1
```

Actual test compile 22.39 s, 12 existing warnings, test result 6 passed/0 failed/357 filtered, 1.38 s. Reviewed disposable localhost fixture permission only. No actual model call in this test suite. Log: `/tmp/ogar-qwen-native-temp-tests.log`. Scoped diff whitespace check clean.

Recompiled the affected real native TUI privately, single job:

```sh
CARGO_TARGET_DIR=/tmp/ogar-s6-target CARGO_INCREMENTAL=0 \
 CARGO_PROFILE_DEV_DEBUG=0 CARGO_BUILD_JOBS=1 \
 cargo build --locked --offline -p memphis-tui
```

Build succeeded in 20.30 s. The previous TS build artifact fingerprints remained valid; the single changed source fingerprint was chat.rs. Original private build and real-model report were preserved. Copied TS dependency artifacts read-only into a new private build root `/tmp/ogar-qwen-memphis-build.temp0.6uQcZQ`, replaced copied TUI with newly compiled binary, computed fresh source and artifact hashes (31 source, 633 artifact entries). Runner requires actual zero sampling temperature in the outgoing local request before forwarding.

## Bounded actual model rerun

```sh
python3 /tmp/ogar-qwen-memphis-local-smoke-temp0.py --surface native
```

One actual generation only, using exact previously installed `qwen2.5:1.5b-instruct`, same prompt `Odpowiedz tylko jednym słowem po polsku: Cześć.`, isolated synthetic onboarding/database, actual compiled native TUI and TS bridge with synthetic no-credits preflight app-server. No real cloud account, auth, personal data or actual live tool execution. Exact local model and architecture max context 32,768 verified; actual local request and loaded context confirmed 4,096. Real native route displayed reply complete via Ollama, preflight prevented any thread/turn start, no denied requests, no timeout.

| Real native result                |             Prior 0.7 |           New 0.0 |
| --------------------------------- | --------------------: | ----------------: |
| Temperature                       | inherited primary 0.7 |  **observed 0.0** |
| Request context / loaded context  |           4096 / 4096 |       4096 / 4096 |
| Output ceiling / tools            |                64 / 0 |            64 / 0 |
| Actual input / completion tokens  |               143 / 5 |           143 / 7 |
| Finish reason                     |                  stop |              stop |
| Native surface elapsed            |       17.616 s (warm) | 26.080 s (reload) |
| Actual answer                     |               Dzięki. |      Dzień dobry. |
| Route/transport                   |                  PASS |              PASS |
| Exact requested one-word greeting |                  FAIL |              FAIL |

New Ollama total duration 25.467 s, model load 7.175 s; actual input evaluation 16.634 s, output evaluation 1.649 s. Native surface itself exited 0; strict runner exit **2** reflects semantic quality only. `Dzień dobry.` is a polite Polish greeting but not the requested literal and not one word. Thus low temperature has not solved exact instruction adherence in the small model/native prompt path. The earlier real TS CLI greeting passed; do not combine this strict native result into an all-surface language-quality pass. One rerun only; no repeated generation search for a lucky answer.

Aggregate result: `/tmp/ogar-qwen-memphis-build.temp0.6uQcZQ/result-native.json`; log: `/tmp/ogar-qwen-native-temp-real.log`. Scope is synthetic account preflight failure, real offline local routing and useful short Polish answer generation on this hardware, **not physical network-disconnection proof, broad language-quality acceptance, or live installed Memphis service acceptance**.

No production config change, restart, deployment, actual cloud request, new model download, commit or push by this validation. Native local text-only fallback remains working and intentionally constrained; more capable local models or carefully evaluated compact-prompt changes could improve semantics in a future separately scoped task.
