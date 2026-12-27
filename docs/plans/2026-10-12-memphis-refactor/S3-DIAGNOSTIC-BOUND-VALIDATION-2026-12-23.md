# Ogar validation checkpoint — S3 diagnostic response and cancellation bound (P1)

Date: 2026-12-23. Local branch `feat/native-brave-search`, base revision `7a5f7512b7391e5f07351da79bd16656b55df604`. Evidence relates to the **local working-tree implementation**, not the base commit alone. Unrelated S4, native Rust, provider health and other agent work preserved. Original finding: `OGAR-INDEPENDENT-REVIEW-2026-12-23.md`, S3/V07.

## Finding and repair

Previously the non-MiniMax diagnostic path used `response.text()` and checked size only after the whole response had been buffered. The MiniMax diagnostic used its normal client's unbounded `response.json()`. Cancellation was available at the probe boundary, but HTTP, MCP and gateway call sites did not pass it.

The repair applies only to **generation diagnostics**, for all four existing diagnostic providers (MiniMax, DeepSeek, GLM and Anthropic):

- Shared `src/providers/bounded-probe-response.ts` enforces a fixed 65,536-byte decoded-response budget. It rejects an advertised oversize content length before reading; it also checks each chunk before copying into a fixed-size buffer, irrespective of header accuracy, chunked transfer or transparent decompression. It rejects repeated empty chunks rather than allowing a microtask loop without budget progression. It decodes/parses only the admitted response. The application cannot control one chunk allocated by the underlying transport but never accumulates an unbounded body.
- Probe error/cancellation paths cancel the response body and release acquired reader locks, with abort listener removal. No indefinite wait on an untrusted cancellation promise; cleanup rejection is swallowed without exposing response content. An abort/deadline can interrupt a stalled read _after headers_, including in a synthetic transport that does not honor the fetch signal itself.
- MiniMax preserves the existing client, request construction, fixed configured destination, redirect rejection, provider-budget call and normal chat behavior. An internal diagnostic-only option selects bounded response reading and bypasses logging/parsing of unsolicited tool-call arguments. This is not a new provider endpoint or provider-wide response cap.
- Fixed diagnostic DTO and outcome taxonomy remain; oversized/malformed admitted content is `invalid-response`; explicit caller cancellation is `cancelled`; diagnostic deadline is `timeout`. No provider response body, raw credential or raw cancellation reason is returned.
- HTTP route forwards request cancellation and actual unfinished response close, removing listeners after completion. The installed Fastify implementation's generic request-close AbortError can follow a fully consumed POST body before the response is finished; this alone is not treated as actual disconnect. Response close remains authoritative for that case; explicit handler timeout is propagated.
- MCP's real SDK `RequestHandlerExtra.signal` is forwarded through the existing scoped approval wrapper to the two probe handlers, without changing authorization or approval binding policy. The gateway diagnostic tool forwards its existing `RuntimeToolContext.abortSignal` when supplied. Existing production turn constructors do not yet populate that signal; see remaining gate below.

Scoped implementation: `src/providers/diagnostics.ts`, new `src/providers/bounded-probe-response.ts`, MiniMax-specific `ChatOptions` and parsing in `src/providers/index.ts`, `src/infra/http/routes/provider-diagnostics.ts`, `src/mcp/server.ts`, `src/gateway/tool-executor/domains/runtime-health-tools.ts`. Focused tests: `tests/unit/provider-diagnostics.test.ts`, `tests/unit/provider-diagnostic-routes.test.ts`, new `tests/integration/provider-probe-cancellation.test.ts`. No change to provider health projections or authorization policy.

## Reproduction and test results

Use the installed local binaries from the repository root and a fresh isolated fixture home; temporary directory names varied between runs. Existing test isolation provisions additional per-test state. All provider responses in these checks are synthetic. MCP uses linked in-memory transports, Fastify tests use injection or local response event fixtures, not a listening socket. No real model, network request, private credential or live authorization state was used.

### Broad diagnostic, route, policy/contract and MiniMax regression selection

```sh
cd /home/memphis/memphis
t=$(mktemp -d)
env -i PATH="$PATH" LANG=C.UTF-8 HOME="$t" TMPDIR="$t" \
  MEMPHIS_HOME="$t/.memphis" DATABASE_URL="file:$t/runtime.sqlite" NODE_ENV=test \
  node_modules/.bin/vitest run \
  tests/unit/provider-diagnostics.test.ts \
  tests/unit/provider-diagnostic-routes.test.ts \
  tests/unit/provider-diagnostics-vault.test.ts \
  tests/unit/cli.providers-diagnostics.test.ts \
  tests/unit/tui-host-provider-diagnostic.test.ts \
  tests/unit/runtime-diagnostic-contracts.test.ts \
  tests/integration/provider-probe-cancellation.test.ts \
  tests/integration/mcp-introspection-contract.test.ts \
  tests/integration/mcp-require-approval.test.ts \
  tests/unit/minimax-h3.test.ts \
  tests/unit/minimax-m31.test.ts \
  tests/unit/minimax-inline-tool-parser.test.ts \
  tests/unit/minimax-inline-toolcall-parser.test.ts \
  tests/unit/minimax-reasoning-loop.test.ts \
  tests/unit/in-process-tool-executor.test.ts
```

Actual exit 0: **156/156** across 15 files. Per-file counts in command order: 34, 6, 5, 2, 3, 2, 3, 4, 6, 21, 36, 11, 6, 3, 14.

Key evidence:

- Oversized decoded streaming responses for all four providers, both missing and dishonest advertised lengths, rejected without calling unbounded body `text()` or `json()`.
- Oversized advertised length rejected before any pull; cleanup rejection does not replace the structured diagnostic result.
- Valid JSON at exactly 65,536 bytes accepted, including a UTF-8 character split across chunks; empty-chunk stream denied.
- MiniMax and DeepSeek stalled post-header bodies abort or time out, with cancellation called and reader released even if mocked cleanup never resolves or mocked fetch itself ignores the signal.
- Existing status mapping, quotas, fixed provider destinations/DTOs, redirect refusal, no secret disclosure, local credential/vault behavior, CLI and TUI behavior, MCP approval/discovery contracts and normal MiniMax/in-process tool behavior remain regression-green.
- Real MCP SDK cancellation notification through linked in-memory client/server, unchanged approval gate, and synthetic stalled body is observed as a cancellation and cleanup. Gateway test exercises an already-supplied runtime abortSignal. Fastify injection completes a normal POST with a generated synthetic diagnostic after the route change.

### Final targeted HTTP lifecycle and integration rerun

```sh
t=$(mktemp -d)
env -i PATH="$PATH" LANG=C.UTF-8 HOME="$t" TMPDIR="$t" \
  MEMPHIS_HOME="$t/.memphis" DATABASE_URL="file:$t/runtime.sqlite" NODE_ENV=test \
  node_modules/.bin/vitest run \
  tests/unit/provider-diagnostic-routes.test.ts \
  tests/integration/provider-probe-cancellation.test.ts
```

Actual exit 0: **11/11** (8 route, 3 integration). Two new route tests establish that a generic close after a complete POST input does not abort an otherwise healthy response, but its subsequently unfinished response close does; and that an explicit handler timeout still cancels after POST input completes. They also check listener cleanup.

**Aggregate: 158 distinct selected cases passed** (156 + 2 new cases; nine rerun cases are not counted twice). This is not the complete repository suite.

### Source checks

```sh
node_modules/.bin/tsc -p tsconfig.json --noEmit
# exit 0 after final source edits
node_modules/.bin/eslint --no-cache \
  src/providers/bounded-probe-response.ts src/providers/diagnostics.ts \
  src/providers/index.ts src/mcp/server.ts \
  src/infra/http/routes/provider-diagnostics.ts \
  src/gateway/tool-executor/domains/runtime-health-tools.ts \
  tests/unit/provider-diagnostics.test.ts tests/unit/provider-diagnostic-routes.test.ts \
  tests/integration/provider-probe-cancellation.test.ts
# scoped exit 0 before final HTTP-specific refinement
node_modules/.bin/eslint --no-cache \
  src/infra/http/routes/provider-diagnostics.ts tests/unit/provider-diagnostic-routes.test.ts
# final changed-file exit 0; legacy .eslintignore notice only
git diff --check
# clean
```

## Limitations and remaining release gate

The bound applies to the diagnostic read path, not all normal model generation, every provider transport or decompressor memory. Native fetch still owns pre-header cancellation and network transport; the new reader owns bounded accumulation and cooperative post-header cancellation. Synthetic fixtures verify the logic, not actual remote provider availability, real compressed payload behavior, live Fastify/socket disconnect, or real account behavior. No live provider/network test, deployment, service restart, or change to genuine credentials occurred.

**Pending end-to-end caller cancellation:** runtime-health tools now forward a true supplied `abortSignal`, but production gateway turn constructors have not yet been wired to pass their actual per-turn cancellation signal. That must be implemented and regression-tested at the owning turn boundary without inventing a cancellation source; do not mark gateway end-to-end cancellation complete from these tests. The MCP signal is tested end-to-end at the SDK/registered-handler level in memory; HTTP cancellation is tested at request/response lifecycle fixtures and normal Fastify injection, not with a live socket.

No authorization policy changed, no additional diagnostic providers were added, and the original S3 diagnostics truth model remains separate from S1 provider health projections and native policy parity. Local scoped regression is green, not proof of the complete S3 stage or live deployment acceptance.
