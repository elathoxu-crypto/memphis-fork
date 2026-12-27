# S1.7/V03 — public error projection validation, 2026-12-23

## Scope and evidence level

This is a bounded local repair of the high-confidence health/error projection
finding in `OGAR-INDEPENDENT-REVIEW-2026-12-23.md`. It is not complete S1.7
acceptance, independent release approval, or evidence of any real secret having
previously appeared in logs. The active checkout is `feat/native-brave-search`,
base `7a5f7512`; this repair was exercised against the mixed, uncommitted local
working tree on Omarchy. Existing unrelated S4, provider, offline fallback, and
context work was retained. No production service restart, build deployment,
commit, push, paid model call, real vault/credential inspection, or generation
network request was performed for this slice.

## Implementation

- `src/providers/health-projection.ts` and `src/core/types.ts`: introduce a closed
  public `ProviderHealthErrorCode` vocabulary and reconstruct fixed text from it.
  A provider health DTO carries only the registered provider name, observed
  Boolean health, valid nonnegative latency, fixed error code/description if
  needed, and a numeric HTTP status only when observed. Reject malformed
  results; do not copy arbitrary fields, raw error messages, causes, stack,
  suggestions, secret-derived lengths or hashes. Legacy exact `HTTP_NNN` status
  strings are parsed into the same bounded numeric representation, not echoed.
- `src/providers/runtime.ts`: chat-adapter health distinguishes unconfigured,
  unavailable, and a classified failure without returning thrown text. The
  legacy generate adapter reprojects fulfilled results and handles thrown
  values safely. No readiness result is upgraded to a real generation proof.
- `src/providers/{shared-llm,decentralized-llm}/{client,adapter}.ts`: project
  HTTP failures and caught exceptions safely in both clients and adapter DTOs;
  retain successful health and elapsed latency. These changes do not add a
  generation request or claim that a configured credential is remotely valid.
- `src/modules/orchestration/service.ts`: `providersHealth()` reprojects fulfilled
  or rejected results, including synchronous throws and malformed accessor
  failures. Credential-bearing provider status is separately classified;
  no Memphis API credential resolution is attempted for local or Codex-auth
  providers. An unavailable credential observation is not a 'missing key' claim.
  Actual classified transport failures are not overwritten by an invented auth
  failure. The original provider `ok` semantics are preserved.
- `src/providers/public-error-projection.ts` and additive
  `codexPublicFailure()` in `src/providers/openai-codex/client.ts`: fixed public
  operation descriptions preserve recognized AppError, Codex and observed HTTP
  classifications. Unknown failures get an explicitly unverified generic reason.
  The Codex text is sourced from its closed code table, not a mutable Error
  message; no change to fallback eligibility or authentication logic.
- `src/modules/orchestration/service.ts`: successful fallback generation traces
  (`trace.attempts[].errorMessage`) now contain only fixed code/description;
  retry and circuit-breaker classification remain unchanged.
- `src/infra/cli/chat-turn.ts`: a caught turn failure produces only the fixed
  public code/description; a throwing model accessor leaves the model unknown.

## Exact validation commands and results

Run from `/home/memphis/memphis` using the existing local dependencies; all
provider requests in these tests are synthetic/mock and no actual LLM account
or vault is used.

```sh
./node_modules/.bin/vitest run tests/unit/provider-health-projection.test.ts tests/unit/orchestration.service.test.ts tests/unit/shared-llm.adapter.test.ts tests/unit/decentralized-llm.adapter.test.ts tests/unit/cli-chat-error-projection.test.ts tests/unit/orchestration.retry-fallback.test.ts
./node_modules/.bin/tsc -p tsconfig.json --noEmit
```

**Observed result:** six test files, **15/15 tests passed**, exit status 0;
TypeScript project typecheck exited 0. Scoped `git diff --check` also passed:

```sh
git diff --check -- src/core/types.ts src/providers/runtime.ts src/providers/shared-llm/client.ts src/providers/shared-llm/adapter.ts src/providers/decentralized-llm/client.ts src/providers/decentralized-llm/adapter.ts src/modules/orchestration/service.ts src/infra/cli/chat-turn.ts src/providers/openai-codex/client.ts tests/unit/orchestration.retry-fallback.test.ts
```

New files `src/providers/health-projection.ts`,
`src/providers/public-error-projection.ts`,
`tests/unit/provider-health-projection.test.ts` and
`tests/unit/cli-chat-error-projection.test.ts` were separately formatted and
covered by the test/typecheck commands above. The initial focused status-route
fixture failed because the mocked scheduler status lacked its `tasks` counters;
this was corrected in the test fixture, and the final commands passed. No
production-status assertion was inferred from mock data.

### Covered interfaces

- The actual Fastify route implementations `GET /v1/providers/health` and
  `GET /api/status`, injected in-process, with real orchestration projection and
  synthetic unrelated scheduler/storage status inputs: 200 responses contain
  fixed status objects, never sentinel text, nested cause or arbitrary raw
  result fields. Registered identity remains authoritative.
- Runtime chat and legacy generate adapters; both shared and decentralized
  health clients/adapters; a synthetic HTTP 401 gives a fixed authentication
  classification with observed status, not its raw body; legacy HTTP 429 keeps
  rate-limit classification.
- Synchronous/asynchronous exceptions, typed timeout, unconfigured/unavailable
  provider, malformed name/extra fields, credential-status rejection without
  falsely claiming missing credentials, and a healthy result with raw extras.
- Successful generation fallback trace (`PROVIDER_TIMEOUT` fixed message) and
  CLI turn result for typed errors, Codex preflight credits reason reconstructed
  after synthetic modification of Error.message, unknown throw values, and a
  throwing model accessor. No synthetic sentinel or nested detail appears in
  public outputs.

## Remaining acceptance gaps

- Do not mark S1.7 or V03 closed. The global CLI uncaught/rejection handlers in
  `src/infra/cli/index.ts` and `formatCliError`/`toAppError` in `src/core/errors.ts`
  retain broad legacy raw-message, suggestion, and optional verbose/stack
  rendering paths. Fix them in a dedicated cross-cutting slice, preserving
  actionable fixed classifications and using synthetic process-level stderr
  tests for ordinary/debug/verbose modes. Other callers that still propagate
  unrelated raw exceptions are not certified by this repair.
- Complete a full S1.7/V03 surface inventory, including logs, CLI process error
  boundaries, native operator diagnostics, tool/HTTP error projections, and
  protected internal evidence. Explicitly test absence of secret-derived
  fragments, lengths, and hashes across the required boundaries. No real
  secret or incident exposure was investigated as part of this fixture work.
- Run a normal integrated verification of the full mixed checkout after the
  separate S2/S3/S4 and offline/model work is reconciled. This record supplies
  local evidence only and does not claim release or live acceptance.
