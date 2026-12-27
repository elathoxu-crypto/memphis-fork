# Private real-local-model smoke preparation — 2026-12-23

**Prepared, not yet a real inference pass.** At the readiness check the exact official Ollama tag `qwen2.5:1.5b-instruct` was still not installed. The original model pull is ongoing; no second pull was started. Do not equate any previous fixture test with real local language model output.

## Build and evidence

Private build root: `/tmp/ogar-qwen-memphis-build.VroFDh`; path marker: `/tmp/ogar-qwen-memphis-build-path`; executable runner: `/tmp/ogar-qwen-memphis-local-smoke.py`. The current Rust TUI was built using an existing isolated target (not installed binaries) in 1m17s:

```sh
CARGO_TARGET_DIR=/tmp/ogar-s6-target CARGO_INCREMENTAL=0 \
 CARGO_PROFILE_DEV_DEBUG=0 CARGO_BUILD_JOBS=1 \
 cargo build --offline --locked -p memphis-tui
```

Private current TS CLI build:

```sh
umask 077
B=$(mktemp -d /tmp/ogar-qwen-memphis-build.XXXXXX)
mkdir -p "$B/home" "$B/tmp" "$B/fixture-codex"
cp package.json "$B/package.json"
cp -a bin scripts "$B/"
ln -s "$PWD/node_modules" "$B/node_modules"
ln -s "$PWD/crates" "$B/crates"
cp /tmp/ogar-s6-target/debug/memphis-tui "$B/bin/memphis-tui"
: > "$B/fixture.env"
env HOME="$B/home" TMPDIR="$B/tmp" MEMPHIS_ENV_FILE="$B/fixture.env" \
 node_modules/.bin/tsc -p tsconfig.json --outDir "$B/dist"
```

The existing synthetic `tests/helpers/codex-app-server-fixture.cjs` was copied with a local Node shebang and fixture marker `preflight-no-credits`. Node and compiled TS bridge are real; the app server is deliberately fake. No original account/token/catalog/credential copied. Native TUI `--help` and script syntax checks passed. The private root contains manifests of 633 artifact SHA-256s (compiled TS dist and selected entrypoints/guard/fixture/native binary/existing read-only NAPI binary) and 31 relevant current source hashes, plus entrypoint hashes. The runner verifies these before checking model readiness or generating. The existing NAPI bridge is a read-only dependency, not rebuilt in this smoke. A separate no-generation baseline check used the real onboarding `applyFirstRunPreview(buildMinimalBaselinePreview())` implementation against an empty isolated fixture, with closed loopback guard: exit 0, two synthetic chains/two blocks. This is a genuine written baseline fixture, not a claim that full operator enrollment/vault setup was exercised.

The executable runner was syntax checked using `python -m py_compile`. Exact actual no-generation readiness command (requires permission for 127.0.0.1 metadata access; no network beyond the local Ollama endpoint):

```sh
python3 /tmp/ogar-qwen-memphis-local-smoke.py --check-only
```

Observed: `{"ok": false, "stage": "model_pending", "model": "qwen2.5:1.5b-instruct"}`, exit 75. Fingerprint gate passed. No inference sent. A subsequent standalone compiled-bridge fixture rehearsal also passed: expected exit 1 / CODEX_NO_CREDITS_PREFLIGHT / safeForLocalFallback:true; account/read observed, no thread/start or turn/start. The copied fake executable required a private CommonJS package marker inside the ESM build root; corrected in the runner and artifact fingerprints, without changing production source. No actual provider call.

## When model is present

Do not start a parallel second pull or concurrent generation. Execute the runner below (approved literal loopback socket/subprocess for synthetic isolated test only). It checks exact tag first and if absent exits 75. If present, verifies actual architecture context from `/api/show` is at least 4096. Then it runs TS CLI first (warming the model), native TUI second. It supports `--surface ts` or `--surface native` to investigate one path; do not loop/retry failures blindly.

```sh
python3 /tmp/ogar-qwen-memphis-local-smoke.py --surface both
```

Actual supported entrypoints are private `node bin/memphis.js ask --input "Odpowiedz tylko jednym słowem po polsku: Cześć." --provider openai --model gpt-6-luna --json` and private `bin/memphis-tui --run-command "Odpowiedz tylko jednym słowem po polsku: Cześć." --json`. A separate temporary private HOME/MEMPHIS_HOME/data root, environment file, SQLite DB, vault paths, audit and CODEX_HOME, synthetic onboarding and fake binary are created per surface, with a cleared environment. There is no live daemon, user history, real account auth, provider key or real operator passphrase. Both actual compiled Memphis paths use the real shared Codex bridge and synthetic app-server preflight refusal; the resulting automatic local fallback is the thing tested, not a direct Ollama invocation masquerading as routing. The fixture records RPC method names; the runner requires actual account/read + config/read and no thread/start or turn/start.

The runner's ephemeral HTTP gate is literal loopback and forwards unchanged requests only to the actual local Ollama server at 127.0.0.1:11434. It allows model metadata paths and a single real /api/chat request per surface, exact model, exact 4096 num_ctx, 1..64 num_predict (below 256), no tools/images, only system/current synthetic user messages (exact prompt or standard Memphis user-input wrapper). No generated tool request is forwarded as a tool call. Any other generation, request or endpoint is refused. It reads actual final response counts and finish reason plus /api/ps actual loaded context, and confirms visible Memphis provider/model/degradation and complete reply. Quality bar is the requested exact Polish greeting, not any plausible text. All output is answer/metadata/counts only; synthetic runtime and raw fixture logs removed afterward. Aggregate results are in private root `result-both.json` or `result-ts.json`/`result-native.json`; report exit 0 only when all selected paths satisfy the gate, exit 2 otherwise.

Node smoke preloading refuses other fetch/socket/dgram network endpoints; native routes use only configured local Ollama and fake Codex executable, with no remote provider credentials or proxy variables in the isolated environment. This is bounded application-level/fixture evidence, not OS-level network namespace isolation. It simulates an eligible account preflight failure, **not an unplugged internet test**. The native headless command has fixed 30-second wait in current implementation; a slow local CPU response may time out. Do not relabel timeout or direct Ollama success as native end-to-end pass. A real prompt sent after exact tag installation and a genuine complete response with observed context/usage are still required.

No shared dist, live env, installed service, real private records, deployment, actual cloud request, model download restart, commit or push occurred during preparation.

## Real local result after completed pull — 2026-12-23

The original download finished with verified SHA-256, manifest written and `success`; exact tag confirmed installed via actual local /api/tags and /api/show. No second pull. Actual model architecture context 32,768 was reported; we deliberately requested and observed a smaller 4,096 usable context.

Actual command was the runner above with `--surface both`, reviewed local TCP/subprocess permission, output captured in `/tmp/ogar-qwen-memphis-real-smoke.log`. Final exit **2** because the native answer did not satisfy the exact requested greeting quality check, although both route and transport checks succeeded. Do not mark the combined strict scenario green.

| Evidence                                       | Actual TS CLI         | Actual native TUI       |
| ---------------------------------------------- | --------------------- | ----------------------- |
| Surface exit                                   | 0                     | 0                       |
| Synthetic Codex preflight before thread/turn   | confirmed             | confirmed               |
| Local degraded provider/model visibly reported | confirmed             | confirmed, native route |
| Actual generations                             | one                   | one                     |
| Model                                          | qwen2.5:1.5b-instruct | qwen2.5:1.5b-instruct   |
| Observed request context / output max / tools  | 4096 / 64 / 0         | 4096 / 64 / 0           |
| Observed loaded context (/api/ps)              | 4096                  | 4096                    |
| Actual terminal reason                         | stop                  | stop                    |
| Actual input / completion tokens               | 166 / 5               | 143 / 5                 |
| Surface elapsed                                | 29.885 s              | 17.616 s (warm)         |
| Ollama total / load                            | 28.379 s / 7.164 s    | 17.031 s / 0.004 s      |
| Actual rendered answer                         | Cześć!                | Dzięki.                 |
| Exact instruction quality                      | **PASS**              | **FAIL**                |
| Rejected or unexpected requests                | none                  | none                    |

This is actual successful local model routing and completed text-only inference on both surfaces, **not** a physical internet disconnection, not independent proof of broad language quality and not an assertion that the native answer was instruction-correct. Native headless did not time out. The same Qwen model responded in Polish but missed the exact greeting constraint on one native sample. Native runtime builds a different compact prompt and currently clones primary temperature 0.7 into offline options; TS provider tuning has a different default. This is a plausible contributor, not causal proof from a single sample. A bounded local-offline tuning/quality follow-up could compare fixed temperatures and a small set of Polish prompts; do not broaden provider/authorization capabilities or use paid cloud retries for this.

The aggregate report is private `/tmp/ogar-qwen-memphis-build.VroFDh/result-both.json`. Both surfaces used cleared private runtime/SQLite/home, genuine synthetic minimal baseline, fake Codex app-server and real loopback Ollama. No real account, production conversation or credential used. No live Memphis configuration changed, service restarted, build installed, deployed, committed or pushed. The downloaded model is installed in local Ollama; activating it in a real Memphis config remains a distinct parent-coordinated action.
