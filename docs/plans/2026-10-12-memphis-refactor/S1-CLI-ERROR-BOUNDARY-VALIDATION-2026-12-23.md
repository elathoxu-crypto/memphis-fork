# S1.7/V03 — public CLI process exception boundary, 2026-12-23

## Scope

Continuation of `S1-ERROR-PROJECTION-VALIDATION-2026-12-23.md` and the CLI
exception findings in `OGAR-INDEPENDENT-REVIEW-2026-12-23.md`. This is a
local synthetic regression and source repair on the mixed, uncommitted
`feat/native-brave-search` checkout (base `7a5f7512`). It does not certify
all logging, native, HTTP, tool, or server-bootstrap paths, and no actual
secret exposure was investigated. No real vault/credential data, network
inference, deployment, commit, or push was performed. Other in-progress
S2/S3/S4/offline work was retained.

## Implementation

- `src/core/errors.ts`: `projectCliError()` reconstructs a fixed public error
  code, description, remediation and status rather than exposing the original
  exception. Known AppError codes and valid status classifications are kept.
  Legacy Node / known-message classification is performed only on a fresh
  internal Error created from its own string data property and code; no raw
  message, nested cause, path, arbitrary suggestion, stack or details are
  output. Unknown throw values and hostile accessors get a fixed internal
  error. A small exact source-reviewed legacy instruction table keeps tested
  CLI validation guidance; dynamic unknown command names/counts are replaced
  by fixed help text rather than repeated. `formatCliError()` now always uses
  this projection; even verbose output includes only a fixed note explaining
  raw exception details are omitted. Direct `toAppError()` behavior for
  unrelated HTTP/internal callers is unchanged.
- `src/infra/cli/error-boundary.ts`: `resolveCliFailure()` preserves critical
  Memphis exit codes 101 (hardening), 102 (corruption), 103 (trust root) with
  fixed descriptions/remediation; known AppError 4xx/5xx remain CLI exit 2/4.
  Global uncaught/rejection handlers report the same safe diagnostic and
  preserve legacy exit 1. Debug/verbose modes add no raw stack.
- `src/infra/cli/index.ts`: actual global handlers and top-level terminal catch
  use the shared boundary; ordinary help command remains unaffected.
- `src/infra/cli/handlers/vault.handler.ts`: the existing protective
  re-initialization refusal now throws typed `CliVaultReinitRefusedError` with
  only the count of existing encrypted entries (non-secret operational
  metadata). Preserve the warning, tested count, and `--force-reinit` caveat;
  omit the path and arbitrary embedded text. This does not bypass the guard or
  authorize a destructive operation.
- `tests/helpers/cli.ts`: subprocess-equivalent in-process helper now uses the
  production resolver for status and output, so tests cannot silently depend
  on the older unsafe formatter.

## Exact validation commands

Run from `/home/memphis/memphis` using existing installed dependencies:

```sh
./node_modules/.bin/vitest run tests/unit/errors.test.ts tests/unit/cli-global-error-projection.test.ts tests/unit/cli.chain-export.test.ts tests/unit/cli.import-json.test.ts tests/unit/cli.classify.test.ts tests/cli/vault-init-refuse-nonempty.test.ts
./node_modules/.bin/vitest run tests/unit/cli-global-error-projection.test.ts
```

First command in restricted execution: **28/32 passed**; five files were green,
and four subprocess tests were blocked with explicit `spawnSync ... EPERM`
(the sandbox does not permit the Node subprocess). The second, identical
subprocess-fixture suite under reviewed normal host execution: **7/7 passed**,
exit 0. Combined unique coverage: **32/32 passed** (25 other tests plus 7
subprocess-boundary tests). No application failure was inferred from the
sandbox prohibition. All subprocesses use the isolated test runtime and a
synthetic error; test fixtures clear host paths and credential variables,
never make remote API calls, and clean their private temporary directories.

Evidence includes:

- actual CLI module-import global uncaught and unhandled rejection handlers in
  isolated subprocesses with `LOG_LEVEL=debug`; exit 1, fixed timeout reason
  and remediation, and no synthetic message/cause/suggestion/stack;
- production terminal catch resolver in a synthetic subprocess retaining the
  actual special exit 102; direct tests for 101/102/103, 2/4, typed known codes,
  opaque rejection values and hostile message getters;
- actual CLI entrypoint `--help` returns success and full help; a synthetic
  unknown command under `--verbose` exits 4 and gives fixed help guidance
  without echoing the synthetic command value;
- pre-existing chain-export, import-write-guard, classify and vault-reinit
  refusal regressions all passed, preserving useful concrete validation and
  guard instructions without suggesting unsafe bypasses as the normal remedy.

Scoped check passed:

```sh
git diff --check -- src/core/errors.ts src/infra/cli/index.ts src/infra/cli/handlers/vault.handler.ts tests/helpers/cli.ts tests/unit/errors.test.ts
```

New files `src/infra/cli/error-boundary.ts` and
`tests/unit/cli-global-error-projection.test.ts` were separately formatted and
exercised directly. Whole-project TypeScript check also exited 0:

```sh
./node_modules/.bin/tsc -p tsconfig.json --noEmit
```

## Remaining acceptance gaps

Do not mark all S1.7/V03 complete. The CLI process exception boundary and prior
provider health/turn/fallback trace slice are verified locally, but unrelated
explicit command print paths and protected diagnostic/logging outputs still
require their own inventory. `src/index.ts` server bootstrap emergency logging,
HTTP/gateway internal mappings of `toAppError()`, native diagnostics, and other
legacy output paths were intentionally not modified here. The exact legacy CLI
static instruction allowlist is intentionally narrow; a new raw error is generic
unless represented by a stable typed/fixed diagnostic rather than copied text.
Run full integrated test and release acceptance after all active work is
reconciled; no live acceptance or deployment is claimed.
