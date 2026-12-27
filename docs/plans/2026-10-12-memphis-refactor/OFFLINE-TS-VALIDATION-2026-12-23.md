# Ogar validation checkpoint — automatic local offline fallback (TypeScript)

Date: 2026-12-23. Repository branch `feat/native-brave-search`, base revision `7a5f7512b7391e5f07351da79bd16656b55df604`. Evidence relates to the **local working-tree implementation**, not to the base commit alone. Unrelated S4, native Rust, provider metadata and other agent changes were preserved. This checkpoint does not attest those other changes.

## Scope and implementation

The OpenAI/Codex turn may switch once to the configured Ollama adapter when the primary fails before an admitted response. The local adapter must be positively verified as bound to a literal loopback URL, be explicitly present in the provider cascade, and satisfy the no-proxy guard. The original turn is not restarted or its tools repeated.

The fixed bridge conditions are:

- `CODEX_NO_CREDITS_PREFLIGHT`, with explicit positive exhaustion evidence and `safeForLocalFallback: true`, before starting the provider turn;
- `CODEX_NO_CREDITS` with that flag only for an explicitly failed, terminal exhaustion report before any model activity;
- `CODEX_NETWORK_UNAVAILABLE_BEFORE_RESULT` with that flag only for exact structured connection-establishment failures with null HTTP status, explicit failed terminal turn and no model activity.

Model activity includes text, assistant/reasoning items, any tool activity and **any usage event**, including input-only usage. Midstream disconnects, generic failures, incomplete or ambiguous terminal state, policy/auth failures, timeout, cancellation, HTTP errors or previously-started tool continuations do not authorize fallback. No error-message substring is treated as proof. Native bridge receives the fixed code and flag; native validation remains a separate workstream.

The degraded turn uses a compact local prompt, preserves active user instruction and explicit system constraints, omits tools and reserves at most 256 output tokens within the local context budget. It rejects returned tool calls rather than executing them. It reports actual provider/model and explicit degraded reason, presents a notice that no tools or external actions are available, and persists the admitted result once. If context is too large to safely fit, it fails rather than dropping the active instruction. Provider-only chat/generate routes cannot fall through to a paid provider or deterministic echo after OpenAI failure. Existing non-OpenAI cascade policy is unchanged.

Primary implementation: `src/providers/openai-codex/{client,bridge}.ts`, `src/gateway/{offline-local-fallback,turn-runtime,chat-loop,chat-types}.ts`, `src/modules/orchestration/service.ts`, `src/providers/runtime.ts`; wiring through `src/infra/work/chat-work.ts`, `src/infra/cli/{chat-turn,interactive-chat,commands/interaction,utils/ask-session}.ts` and `src/app/bootstrap.ts`. Synthetic tests in `tests/helpers/codex-app-server-fixture.cjs` and relevant unit suites.

## Reproduction commands and results

Run from the repository root using the installed local binaries; private fixture homes below are created anew, and no real credentials are inherited. Vitest's existing isolation setup provides additional per-test fixtures. The commands below reproduce the recorded suite selections and isolate the environment (temporary paths varied per invocation).

### 1. Fake Codex protocol suite: 49/49 passed

```sh
cd /home/memphis/memphis
t=$(mktemp -d)
env -i PATH="$PATH" LANG=C.UTF-8 HOME="$t" TMPDIR="$t" \
  MEMPHIS_HOME="$t/.memphis" DATABASE_URL="file:$t/runtime.sqlite" NODE_ENV=test \
  node_modules/.bin/vitest run tests/unit/openai-codex.test.ts
```

The fake app-server subprocess could not reliably spawn in the restricted executor (EPERM). An approved, narrowly scoped execution of the **synthetic protocol fixture only** outside that restriction completed green. No installed Codex account or real provider was invoked. Categories include positive preflight exhaustion and exact connection failure; negative partial text, hidden item, tool item, input-only usage, HTTP forbidden, midstream disconnection, ambiguous or generic failure; existing model catalogue/account metadata and protocol regressions.

### 2. TS integration/regression selection: 70/70 passed across 8 files

```sh
t=$(mktemp -d)
env -i PATH="$PATH" LANG=C.UTF-8 HOME="$t" TMPDIR="$t" \
  MEMPHIS_HOME="$t/.memphis" DATABASE_URL="file:$t/runtime.sqlite" NODE_ENV=test \
  node_modules/.bin/vitest run \
  tests/unit/turn-runtime.test.ts \
  tests/unit/orchestration-failover.test.ts \
  tests/unit/orchestration-cascade.test.ts \
  tests/unit/orchestration.retry-fallback.test.ts \
  tests/unit/http-routes-chat.test.ts \
  tests/unit/interactive-chat-runtime.test.ts \
  tests/unit/cli.agent-runtime.test.ts \
  tests/unit/gateway.chat-loop.test.ts
```

Categories: safe transition to configured local Ollama; no retry after activity or an existing tool continuation; deny remote endpoints/proxy configuration; no silent paid alternative; no schemas or tool execution; refuse hallucinated tool calls; preserve explicit custom prompt and user instruction; visible degraded notice and actual provider/model; single persistence; unchanged independent legacy cascade paths and HTTP/CLI/channel behavior. Earlier fixture failures arose from changed Ollama context-limit semantics (no assumed fixed 8192 without explicit configuration); fixtures were corrected to declare the test context rather than reintroducing a false model limit.

### 3. Focused final regression rerun: 50/50 passed across 3 files

```sh
t=$(mktemp -d)
env -i PATH="$PATH" LANG=C.UTF-8 HOME="$t" TMPDIR="$t" \
  MEMPHIS_HOME="$t/.memphis" DATABASE_URL="file:$t/runtime.sqlite" NODE_ENV=test \
  node_modules/.bin/vitest run \
  tests/unit/turn-runtime.test.ts \
  tests/unit/orchestration-failover.test.ts \
  tests/unit/http-routes-chat.test.ts
```

This rerun includes two additional distinct cases: provider-only generation cannot select an earlier paid cascade alternative after a failed OpenAI turn; a stale/remote bound adapter or proxy is refused even when the current environment URL appears local.

**Aggregate: 121 distinct passing cases** (49 fake protocol + 70 first TS run + 2 new cases). The 48 repeated cases in the final 50-case run are deliberately not counted twice. These are selected tests, not the entire repository suite.

### Source checks

```sh
node_modules/.bin/tsc -p tsconfig.json --noEmit
# exit 0 before final small guard/lint edits
node_modules/.bin/eslint --no-cache \
  src/providers/openai-codex/client.ts src/providers/openai-codex/bridge.ts \
  src/providers/runtime.ts src/gateway/offline-local-fallback.ts \
  src/gateway/turn-runtime.ts src/gateway/chat-types.ts src/gateway/chat-loop.ts \
  src/modules/orchestration/service.ts src/infra/work/chat-work.ts \
  src/infra/cli/chat-turn.ts src/infra/cli/interactive-chat.ts \
  src/infra/cli/commands/interaction.ts src/infra/cli/utils/ask-session.ts \
  src/app/bootstrap.ts tests/helpers/codex-app-server-fixture.cjs \
  tests/unit/openai-codex.test.ts tests/unit/turn-runtime.test.ts \
  tests/unit/orchestration-failover.test.ts
# scoped lint exit 0 (legacy ESLint-ignore warning not a failure)
git diff --check
# clean
```

Final focused rerun and scoped lint passed after the final guard changes. No repo build output or deployment was produced.

## Operational configuration and remaining gate

- Primary OpenAI provider remains the preferred route. The configured cascade must include `ollama` (e.g. `MEMPHIS_PROVIDER_CASCADE=ollama,local-fallback`); the echo adapter is **not** authorized as OpenAI offline failover. `MEMPHIS_PROVIDER_AUTO_FAILOVER=0` or `false` disables the new path.
- `OLLAMA_URL` must resolve to the actual bound, literal plain HTTP loopback endpoint (default `http://127.0.0.1:11434`; literal IPv6 loopback is supported). No DNS hostnames, credentials, non-root paths, query/fragment, redirect or proxy. Automatic fallback fails closed if proxy variables or Node environment-proxy mode are set.
- Ollama must have a genuinely installed, locally usable model, selected by its configured default. Configure a positive `OLLAMA_NUM_CTX` consistent with the installed model and host resources. Provider-only path uses a conservative 2048 budget when explicit context metadata is absent; the guarded turn must fit the applicable context limit. The intended small local model is `qwen2.5:1.5b-instruct`; actual installation, context capacity, response latency and quality are separate provider acceptance evidence.
- **No real model inference, OpenAI/Codex subscription usage, live data, live service, deployment, actual internet-disconnect experiment or actual account exhaustion experiment was performed by this TS validation.** The protocol/adapter behavior is evidenced only by controlled synthetic fixtures. A live acceptance must separately verify a locally installed model, actual isolation from network/paid providers, observable user-visible degradation, restoration of preferred routing for subsequent fresh turns, and no tool side effects or duplicate persistence.

TS offline-fallback implementation is locally regression-green within this scope; it is not yet a claim that the deployed service works offline.
