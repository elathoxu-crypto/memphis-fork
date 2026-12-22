# S1–S9 execution record

## S3 — credential and provider diagnostics — 2026-12-22

Author: mavis (MiniMax Code session mvs_30d2d79960584f4692c6a2da6814659e);
self-review, no independent PR review.

S3.1–S3.4: `src/providers/diagnostic-contract.ts` defines three fixed
operation DTOs (`credential.inspect`, `credential.probe`, `provider.probe`)
with schemaVersion/operation/requestId, provider, credentialSource,
credentialState, fixed outcome enum, and a `verification` object carrying
actual `level` (`configuration`/`local-decryption`/`remote-authentication`/
`generation`), `status`, checkedAt, measured durationMs, freshness
(`cached`, `stale`, `freshUntil`; 5-minute TTL and `markCachedProbeEvidence`
helper). `src/providers/diagnostics.ts` implements:
- inspect: configuration/vault metadata presence with no decrypt and no
  provider request (`listVaultEntryMetadata` only);
- local probe: vault/plaintext credential authentication via bounded-use,
  never a network call and never claiming remote success;
- remote probe: destination allowlist from configured base URLs only
  (HTTPS, no userinfo/query/fragment, redirects rejected), 15 s default
  bounded deadline (clamped 100 ms–30 s), user cancellation, response size
  and shape validation, mapping of 400/401/403/404/408/422/429/5xx and
  network/timeout/cancel/invalid-response/timeout-redirect classifications.
The MiniMax client is reused for `minimax`; equivalent fixed probe adapters
were added for configured `deepseek`, `glm` and `anthropic` providers. Missing
providers return not-configured; no placeholder credential is invented.

S3.5–S3.6: audit events are fixed projections with no raw exceptions,
headers, bodies or credential fragments: `credential.inspect`,
`credential.probe`, `provider.probe.allowed`, `.started`, `.finished`,
`.cancelled`, `.denied`. Remote quota is persisted in
`<data>/state/provider-probe-quota.sqlite` (0600, SQLite transaction):
10 remote probes per provider per 15 minutes across process restarts; it
protects paid provider spend and upstream rate limits, not secrecy
(declared in ARCHITECTURE). `inspectCredential`/`probeCredential`/
`probeProvider` and freshness helpers are exported for all surfaces.

S3.7: surfaces share the same DTOs:
- CLI: `providers inspect`, `providers credential-check`,
  `providers probe` (`src/infra/cli/handlers/system.handler.ts`);
- HTTP: authenticated `GET /v1/providers/inspect`, `POST
  /v1/providers/credential-probe`, `POST /v1/providers/probe`; the last two
  are also in the sensitive rate-limit set;
- MCP: `memphis_credential_inspect` (tier 0), `memphis_credential_probe`
  (tier 1), `memphis_provider_probe` (tier 2), registry-derived schemas,
  manifest v1 regenerated (67 tools) and exposed in the in-process executor;
- native TUI: `/providers inspect|credential-check|probe <provider>` maps to
  the `providers.diagnostic` host capability and renders the fixed DTO.

Tests: new/updated `provider-diagnostics.test.ts` (23), `provider-diagnostics-vault.test.ts`
(5), `provider-diagnostic-routes.test.ts` (4), `tui-host-provider-diagnostic.test.ts`
(3), `cli.providers-diagnostics.test.ts` (2), plus provider-vault/H3 and
manifest/schema/surface audits: 10 files / 78 tests passed; scoped eslint
clean; `tsc --noEmit` clean; tool manifest generator up to date. Rust
`cargo test -p memphis-tui`: 196 passed (including providers diagnostic
command mapping); earlier `cargo test -p memphis-operator` 334 lib + 7
integration passed for the S2-C policy changes.

Deploy: service stopped, full backup, `npm run build` exit 0; dist diff 12 JS
artifacts (new `provider-diagnostics.js` route and `diagnostic-contract.js`);
new TUI `0d193471…` passed the native stream completion probe; `index.node`
unchanged `a553a21a…`. Restart: MainPID 435131, active, NRestarts=0; health
healthy, chain integrity ready 559/0; doctor 49 pass / 11 warn / 0 fail; TUI
check-only ok; recovery empty; seven protected files byte-identical. Live CLI
smoke returned no secret values: `credential.inspect` configured/configuration
passed and `credential.probe` usable/local-decryption passed (no paid remote
probe was run). Backup/rollback:
`/home/memphis/.memphis-backup-s3-diagnostics-dxudOS`.


## S2-C — grants, native policy parity, vault-use separation and V05 tests — 2026-12-22

Author: mavis (MiniMax Code session mvs_30d2d79960584f4692c6a2da6814659e);
self-review, no independent PR review.

S2.3 explicit grant context: `Tier3Session` now carries `grantId`,
`principal`, closed `scope: ['tier3:session']` and the global
`revocationVersion` epoch, in addition to surface/actor, issue time and expiry.
Persistence writes a schema-2 envelope (`schemaVersion`,
`revocationVersion`, `sessions`) with 0600 atomic writes. Readers reject
unknown schema versions, unknown scopes, unbound v2 entries and sessions from
an older revocation epoch; legacy schema-1 arrays migrate preserving original
`grantedAt`/`expiresAt` bounds under epoch 0. `revokeAllTier3Sessions`
(logout/global revoke) increments the epoch, drops all grants, persists empty
state and emits `tier3-revoke-all`. Rate-limit errors and Telegram passphrase
failures now carry fixed text without raw exception details.

S2.4 native parity: `chat_tool_executor.rs` reads `tool_permissions` from the
shared SQLite database (missing table means no explicit policy) and enforces
`deny` (gate `policy_denied`), `require-approval` (gate `approval_required`)
and unknown policies fail closed (gate `policy_denied`) on the native
dispatcher, in addition to the existing tier ceiling. Native errors use a new
`OperatorError::ToolDenied` variant; `chat.rs` projects it through
`project_tool_error` into the same structured `TOOL_DENIED` DTO (gate, tool,
surface, required/max tier, narrow remedy kind/hint) used by TS surfaces.
Existing unknown/tier messages remain substring-compatible.

S2.5: native and TS denials now share the structured DTO without blanket
global tier-raising advice.

S2.6 vault inventory: `ARCHITECTURE.md` now records every vault-read
entrypoint with class, authorization and plaintext-return status. Explicit
human export remains gated CLI `vault/secret get` and authenticated HTTP
`/v1/vault/decrypt`; no raw vault-get MCP/runtime tool is registered
(`memphis_vault_list` is metadata-only and native-only; legacy
`src/mcp/tools/vault-get.ts` is a non-advertised session-gated helper).
Provider resolution (`resolveProviderKeyResult`/`resolveProviderVaultKey`) and
the MiniMax H3 dedicated video credential now use `withVaultSecret`
bounded-use instead of `readVaultSecretByKey`, so provider-use audits emit
`vault.bounded-use` and callback failures are fixed classifications.
`tests/unit/vault-surface-inventory.test.ts` pins the invariants.

S2.7 tests: new cross-session authorization tests cover operator-gate context
keying, fresh-process revoked/expired/revoked-all grants, surface/actor
scoping after reload, and MCP approval requests consumed only by the
originating MCP session (another server session cannot reuse the approved
id). Existing malicious-tool-output and prompt-injection tests in
`tests/unit/turn-runtime.test.ts` and `tests/unit/security.content-scan.test.ts`
remain green.

Verification: TS S2-C selection 9 files / 115 tests passed, additional
vault/provider selection 7 files / 61 tests passed; `tsc --noEmit` clean;
scoped eslint clean. Rust `cargo test -p memphis-operator`: 334 lib passed
(1 ignored) plus 7 integration tests passed. `npm run build` exit 0 (Rust
recompiled memphis-operator/TUI); dist diff 5 JS artifacts; `index.node`
unchanged (`a553a21a…`); new TUI binary `b02c7cb1…` passed the native stream
completion probe before service start. Restart: MainPID 423954, active,
NRestarts=0; health healthy, chain integrity ready 559/0; doctor 49 pass /
11 warn / 0 fail; TUI check-only ok; recovery empty; seven protected files
byte-identical. Backup/rollback:
`/home/memphis/.memphis-backup-s2-grants-policy-Kad0rZ`.


## S2-B — MCP input schemas generated from the registry contract — 2026-12-22

Author: mavis (MiniMax Code session mvs_30d2d79960584f4692c6a2da6814659e);
self-review, no independent PR review.

All 62 MCP tool registrations now use `registryMcpInputSchema(<tool>)`
instead of 48 hand-maintained inline Zod shapes (the remaining 14 already
did). `registryMcpInputSchema` returns the shape from `TOOL_REGISTRY` with a
`Record<string, z.ZodAny>` compile-time view so handlers keep their existing
runtime-validated argument access while schemas have a single source. One
handler (`memphis_cron`) explicitly casts to its domain input type; the
unused local `caseTypeSchema` copy was removed.

`tests/unit/tool-schema-audit.test.ts` now pins MCP-vs-registry schema parity:
zero key, required, type or constraint differences for MCP. The schema audit
now reports 0 key/required/type mismatches and 0 MCP-vs-registry constraint
differences; the remaining 77 constraint differences are executor-vs-registry
only. Targeted tests: 6 files / 36 tests passed; `tsc --noEmit` clean;
scoped eslint clean.

Deploy: full backup, `npm run build` exit 0, only `dist/mcp/server.js` changed;
TUI (`e652bc1f…`) and `index.node` (`a553a21a…`) unchanged. Restart: MainPID
414006, active, NRestarts=0; health healthy, chain integrity ready 559/0;
doctor 49 pass / 11 warn / 0 fail; TUI check-only ok; recovery empty; seven
protected files byte-identical. Backup/rollback:
`/home/memphis/.memphis-backup-s2-mcp-schemas-3zqIN6`.


## S2-A — versioned tool manifest and structured denials — 2026-12-22

Author: mavis (MiniMax Code session mvs_30d2d79960584f4692c6a2da6814659e);
self-review, no independent PR review.

S2.1/S2.2: `src/gateway/tool-manifest.ts` defines manifest v1 from
`TOOL_REGISTRY` + `NATIVE_TOOL_CONTRACTS`: per-tool schema version, tier,
capability, derived effect class/side-effect flag, supported surfaces,
executors, policy mapping, gateway-hidden flag, feature flag, deprecation
metadata and input/output JSON schemas (v1 output schema baseline is an open
JSON object; explicit `ToolMeta.outputSchema` can close it per tool).
The builder fails closed on native contracts without registry metadata, missing
input schemas, tier/capability drift and bad deprecation references; the
strict parser explicitly rejects unknown manifest/schema/entry versions,
unknown capabilities, surfaces and executors.

`scripts/sync-tool-manifest.mts` (`npm run -s ops:sync-tool-manifest`) generates
`docs/generated/tool-manifest.v1.json` (104 KB, all 64 tools), verifies the
native manifest against the Rust catalog and dispatcher names, and also
validates the serialized manifest round-trip. `--check` exits 1 on drift and
is wired into CI next to the existing native-tier drift gate.

S2.5: `src/gateway/tool-denial.ts` defines the structured `TOOL_DENIED` DTO
(`gate`, `tool`, `surface`, `requiredTier`, `maxToolTier`, `featureFlag`,
`reason`, narrow `remedy`). The turn-runtime surface gate, in-process executor
(policy deny, approval, unknown, native-only, feature-disabled) and MCP server
(policy deny and approval-pending responses) now emit it without blanket
global tier-raising advice. Unclassified tool names fail closed on every
surface even when the legacy `allowUnknownTools` flag is set.

Tests: new `tests/unit/tool-manifest.test.ts` (7) and
`tests/unit/tool-denial.test.ts` (3); updated surface-policy and in-process
executor expectations. Targeted verification: 16 files / 151 tests passed,
then manifest/denial selection 4 files / 31 tests; `tsc --noEmit` clean;
scoped eslint clean; both generator `--check` gates up to date.

Deploy: service stopped, full backup, `npm run build` exit 0, diff limited to
6 JS artifacts (`gateway/surface-policy.js`, `gateway/tool-denial.js`,
`gateway/tool-executor.js`, `gateway/tool-manifest.js`,
`gateway/turn-runtime.js`, `mcp/server.js`); TUI (`e652bc1f…`) and
`index.node` (`a553a21a…`) unchanged. Restart: MainPID 408714, active,
NRestarts=0; health healthy, chain integrity ready 559/0; doctor 49 pass /
11 warn / 0 fail; TUI check-only ok; recovery list empty; seven protected
files byte-identical. Backup/rollback:
`/home/memphis/.memphis-backup-s2-tool-manifest-JIg6ep`.


## E18-MCP-ERRORS — fixed MCP/bootstrap error projections (S1.7) — 2026-12-22

Author: mavis (MiniMax Code session mvs_30d2d79960584f4692c6a2da6814659e);
self-review, no independent PR review.

Remaining MCP tool error surfaces no longer serialize dependency exception
text. `chain_verify`, `code_read`, `db`, `embed_store`, `embed_search`,
`fs_ops`, `fs_write`, `glob`, `grep`, `health_check`, `package`, `recall`
warnings, `schedule`, `self_plan_advance`, `self_deploy_verify`,
`self_pr_open`, `soul_write` audit warning, `exec` spawn audit/throw,
`git` failures, `self_modify` unexpected exceptions and
`self_modify_auto_revert` now return fixed classifications (fs errors retain
only the safe errno via `safeIoErrorCode`). `self_modify` keeps the dedicated
`Blocked self-modify content` classification. `bootstrap` startup-context
search errors, auto-migration stderr, chain-verify audit details and soul
manifest audit details carry fixed reasons instead of raw `error.message`.

A new `tests/unit/mcp-tool-error-dto.test.ts` (7 tests) drives synthetic
sentinels through chain-verify, db, fs-ops, fs-write, grep, health-check and
schedule failures and asserts the fixed output without the sentinel.
Updated `mcp-tools-extended`, `mcp/tools`, `mcp/soul-tools`,
`self-modify-lifecycle`, `self-modify-revert`, `self-coding-deploy-verify`
and `self-coding-pr-open` expectations assert sentinel absence as well.

Targeted TypeScript run: 15 files / 133 tests passed, including both new
sentinel suites; `tsc -p tsconfig.json --noEmit` clean; scoped eslint clean.
`npm run build` exit 0; 30 expected JS artifacts deployed; `target/debug/memphis-tui`
(`e652bc1f…`) and `index.node` (`a553a21a…`) unchanged. Backup/rollback:
`/home/memphis/.memphis-backup-e18-error-projection-uTfEYn`.

## E18-HTTP-ERRORS — fixed HTTP/restart error projections (S1.7) — 2026-12-22

Author: mavis (MiniMax Code session mvs_30d2d79960584f4692c6a2da6814659e);
self-review, no independent PR review.

HTTP routes and restart surfaces now project fixed codes instead of raw
`error.message`: `/v1/config/{set,delete,get,list,history}`
(`CONFIG_*_FAILED` with audit reasons), `/api/decide`
(`DECISION_APPEND_FAILED`), `/api/{journal,recall,search}`
(`JOURNAL_APPEND_FAILED`, `RECALL_FAILED`, `SEARCH_FAILED`),
`/api/model-d/proposals` log warning (`MODEL_D_PERSIST_FAILED`),
`/v1/soul/{replay,loop-step}` (`SOUL_REPLAY_FAILED`,
`SOUL_LOOP_STEP_FAILED`), `/v1/chat/generate` queue metadata and non-AppError
response (`CHAT_GENERATION_FAILED`), `/v1/ops/config/set` validation failure
(fixed text) and restart passphrase-check failures on HTTP, CLI and MCP.
HTTP response/audit payloads carry fixed reasons only.

A new `tests/unit/http-route-error-dto.test.ts` (8 tests) injects a synthetic
sentinel into chain-adapter, soul adapter, memory deps and chat
orchestration failures, asserting fixed response/audit/log shapes and
sentinel absence.

## E18-ERROR-PROJECTION deploy and verification — 2026-12-22

Both slices were deployed together from one build: service stopped, full
`dist`/TUI/index backup taken, `npm run build` exit 0, diff limited to the 30
expected JS artifacts, verified TUI/index restored/unchanged, service
started. The first start hit a stale empty `data/queue.wal.lock` (mtime
14:00, no process holding it) and the service failed four times; the stale
lock was removed, `systemctl --user reset-failed` cleared, then started:
MainPID 399853, ActiveState active, NRestarts=0. Health `healthy`, checks
ok, chain integrity `ready` (559 checked, 0 invalid), `memphis chain verify
--json` ok (10 chains, 3987 blocks), doctor 49 pass / 11 warn / 0 fail /
zero required failures, TUI `--check-only` ok, recovery list empty, all seven
protected files byte-identical. `queue.wal.lock` stale-lock handling remains
a follow-up (S4/recovery robustness). Rollback: run
`/home/memphis/.memphis-backup-e18-error-projection-uTfEYn/rollback.sh`.


## E18-WEB-SEARCH — fixed error projection (S1.7) — 2026-12-22

Author: mavis (MiniMax Code session mvs_30d2d79960584f4692c6a2da6814659e);
self-review, no independent PR review.

`memphis_web_search` (DuckDuckGo HTML scrape) now returns the fixed error
`Search failed` on transport exceptions instead of echoing the exception text;
HTTP failures already used the fixed `Search request failed: HTTP <status>`.
A new `tests/unit/web-search.test.ts` (4 tests) covers the empty-query refusal,
the fixed HTTP failure without the provider body, the fixed transport failure
without exception text, and the parse happy path.

Build `npm run build` exit 0; deployed `dist/mcp/tools/web-search.js` only;
`target/debug/memphis-tui` and `index.node` unchanged. One controlled restart:
healthy after 24 s, MainPID 384126, NRestarts=0, health checks ok, chain
integrity ready 559/0, protected hashes unchanged, check-only ok. Evidence/
rollback: `/home/memphis/.memphis-backup-e18-web-search-TOLlbS`.

## E18-BRAVE — fixed search error projections (S1.7) — 2026-12-22

Author: mavis (MiniMax Code session mvs_30d2d79960584f4692c6a2da6814659e);
self-review, no independent PR review.

`memphis_brave_search` no longer echoes provider error bodies or transport
exception text in either arm:

- HTTP non-2xx: `Brave Search API error: HTTP <status>` plus the fixed 401/429
  hint only (the provider body is dropped);
- transport or parse failure: `Brave Search failed` (exception, cause and
  parse text are dropped).

The shared contract fixture `tests/fixtures/brave-search-contract.json` was
updated for the three error cases and is still run by both arms. TS: 3 files,
40 tests (`brave-search`, contract, `brave-handler`); Rust: `brave_search` 10
unit tests + 1 contract test. New assertions prove that "bad key", "too many",
"bad query", "server boom", "ENETUNREACH" and a synthetic transport sentinel
are not echoed.

Build `npm run build` exit 0. Deployed `dist/mcp/tools/brave-search.js` and the
rebuilt `target/debug/memphis-tui` (`e652bc1f…`); `index.node` unchanged
(`a553a21a…`). New binary: check-only ok, stream-completion probe ALL
EXPECTATIONS PASSED. One controlled restart: healthy after 22 s, MainPID
382225, NRestarts=0, health checks ok, chain integrity ready 550/0, protected
hashes unchanged, recovery list 0/0. Evidence/rollback:
`/home/memphis/.memphis-backup-e18-brave-KMc5FZ` (`verification.json`,
`rollback.sh`).

## Declared revision for the 2026-12-22 gate runs

The gate suites executed on 2026-12-22 ran against one runtime source state.
That state is now committed on `feat/native-brave-search` in the 2026-12-22
commits (native completion/recovery, providers M4, recovery reconcile, glob
`fd --exclude`, worker/queue, setup/guards, soul manifest, ops-status, docs,
the SQLite-journal failure test, and this record). The declared revision is
the commit that adds this record (`docs(plans): execution record, durability
boundary and 2026-12-22 gate runs`); its commit/tree hashes are written in the
follow-up note appended right after it.

An earlier working-tree tree hash computed with a temporary index
(`89b0ff3f64e39659b2915d2032a755b21478c837`) is superseded: it was computed
while the unanchored `work/` ignore rule still masked the new
`src/infra/work/outcome-contract.ts`, and because the temporary index starts
empty, `git add -A` also skipped files that are tracked but matched ignore
rules (71 files, e.g. `docs/operator/*`, a `*.bak` provider fixture). That
tree was not self-contained. The rule is anchored to `/work/` in the worker
commit; the committed tree of the record commit is the coherent state.

The S1.4/V01/V02/V04/V11/V03 fixture runs happened earlier the same day on the
same runtime source; only test files and docs were added afterwards (new
journal-failure test, native `vault_snapshot` test, entries in this file and
ARCHITECTURE).

Follow-up note (added by the next commit): declared revision =
`1577714cc0967f9cee41432d1ebf342147ff3844`, tree
`1c000d0b3509c1dca068a1dcf98c6591698d4993`. The only change in the next commit
is this note.

## S1.7 transport error-surface scan — 2026-12-22

Read-only inventory scan on the current uncommitted tree; no runtime source or
artifact changed, no deployment, no commit.

The HTTP route layer and MCP tool layer were scanned for public responses that
carry a raw `error.message` / `String(error)` instead of a fixed DTO:

- HTTP vault routes: all failure paths go through `vaultFailure()` (fixed
  reader messages or a fixed fallback code). The earlier note that these catch
  blocks expose arbitrary `error.message` no longer matches the source.
- HTTP routes still returning a raw exception message: `chat`, `config`,
  `decisions`, `memory`, `model-d`, `operational-config`, `soul`. None of these
  is a vault-secret export path; they are recorded as candidates for the
  complete matrix. No credential disclosure was demonstrated in this pass.
- MCP tools returning raw exception text: 21 files (`brave-search`,
  `chain-verify`, `code-read`, `config`, `db`, `embed`, `fs-ops`, `fs-write`,
  `git`, `glob`, `grep`, `health-check`, `recall`, `restart`, `schedule`,
  `self-deploy-verify`, `self-modify`, `self-plan`, `self-pr-open`, `soul`,
  `web-search`). `config` passphrase-failure text comes from the operator gate;
  `embed`/`brave-search`/`web-search` surface provider error text. `wallet-sign`
  and `minimax-h3` keep their fixed DTOs from E18-WALLET / E18-H3.
- V03 sentinel fixtures re-run (9 files / 113 tests) passed earlier the same
  day; no new disclosure was observed.

This is an inventory, not a closure: S1.7 and V03 remain open for a complete
transport/diagnostic sentinel matrix that puts sentinels through these remaining
raw-error surfaces (success, nested failures, headers, async rejection) and
converts any demonstrated exposure to fixed DTOs.

## V03 sentinel/diagnostic fixtures re-run — 2026-12-22

Read-only verification on the current uncommitted tree; no runtime source or
artifact changed, no deployment, no commit.

V03-focused sentinel and diagnostic fixtures re-run: 9 files, 113 tests passed
— `vault-error-surfaces`, `vault-init-result`, `provider-diagnostics`,
`wallet-sign`, `minimax-h3`, `openai-codex`, `backup-env-redacted`,
`backup-pepper-restore-path`, `test-runtime-isolation`. Related sentinel
coverage also ran green earlier the same day in the S1.4/V01/V02 sets
(`vault-reader-surfaces`, `vault-boundary`, `config-reload-secrets`,
`security-audit-errors`, `provider-vault-alias`). No new disclosure was
observed in this pass; it re-establishes the existing bounded sentinel coverage
on this tree. V03 and S1.7 remain open for the complete transport/diagnostic
matrix at one declared revision.

## V04 cache/alias evidence re-run — 2026-12-22

Read-only verification on the current uncommitted tree; no runtime source or
artifact changed, no deployment, no commit. V04-focused fixtures were re-run
against one tree: 7 files, 42 tests passed.

- Config-generation cache invalidation: `vault-cache-lifecycle` — the derived
  key is cleared after an accepted reload, retained for no-op, dry-run and
  rejected changes, invalidated and cleared on an accepted configuration
  generation, cleared by explicit invalidation; an unchanged key is reused
  while entry replacement and removal are immediately visible.
- Long-lived external pepper rotation: `vault-pepper-cache-processes` — warm
  TS and native processes reject an externally rotated pepper and accept it
  after a fresh configuration load.
- Replacement / removal and entry selection: `vault-entry-delete` (every entry
  with the key removed, others preserved, zero removals reported for an
  unknown key) and `vault-entry-parity` (BOM-preserving reads, append-order
  selection rather than timestamp, legacy tags/metadata without rewriting,
  extension metadata preserved when another key is deleted).
- TS/native alias parity: `provider-vault-alias-parity` with 4 provider cases
  (minimax, deepseek, glm, anthropic) covering aliases, newest entries and
  explicit-reference failures; `provider-vault-alias` covers the configured
  reference in both resolution APIs plus missing-entry versus decryption
  failure.
- `runtime-config-snapshot` pins provenance and generation and exports
  identical absolute paths to native.

This packages the V04 clause evidence on this tree; acceptance at one declared
revision remains open (see the VALIDATION matrix).

## V11 launch-path fixtures re-run — 2026-12-22

Read-only verification on the current uncommitted tree; no runtime source or
artifact changed, no deployment, no commit.

Nine launch/path fixtures re-run, all passing: 9 files, 57 tests —
`runtime-launch-paths` (fresh launch contexts, inherited explicit paths
preserved over dotenv across a second start), `install-root`,
`config.paths`, `service.command`, `rust-tui-launcher`,
`bin-memphis-launcher`, `paths-bridge-parity`, `vault-paths` and
`env-dotenv-loading`. Together with the earlier E18-LAUNCH-PATHS evidence this
re-establishes the local V11 launch-path cases on this tree. Memory and release
gates are separate; full V11 acceptance remains open.

## V01 config-surface fixtures re-run — 2026-12-22

Read-only verification on the current uncommitted tree; no runtime source or
artifact changed, no deployment, no commit.

`config-writer-surfaces` reconciles one encrypted v2 fixture across every
supported configuration mutation surface: dotenv and env-file writers, MCP
`memphis_config_set`, HTTP `/v1/ops/config/set` (secret-tier gate returns 403;
there is no elevated HTTP config-write route), the TUI host `config.set`
(seeded tier-3 session), CLI `config set` (unsupported command → usage text) and
a fresh process reading the unchanged files through TS/NAPI and native. Pepper
replacement and unset are rejected with `pepper-rotate` guidance in every
writer that accepts them; state, entries, `.env` bytes, process environment,
runtime generation snapshot and the decrypted credential stay unchanged, and
neither pepper nor secret appears in outputs.

Config-related fixtures re-run, all passing:

- 10 files / 79 tests: `config-writer-surfaces`, `config-writer-pepper`,
  `config-write-safety`, `config-mutability`, `config-production-safety`,
  `config.load`, `config-profiles`, `config-reload-provider-swap`,
  `config-reload-secrets`, `runtime-config-snapshot`.
- 10 files / 90 tests: `config-hot-reload`, `config.env-registry`,
  `config.load.stdout-safety`, `config.paths`, `config-show-redaction`,
  `config-surfaces`, `config-thresholds`, `config-transaction`,
  `mcp-config-set`, `cognitive-config-loader`.
- 1 file / 8 tests: integration `config-hot-reload-tui`.

This re-establishes the V01 surface reconciliation on this tree; V01 and
S1.4/S1.7 / V02–V04 / V11 acceptance remain open per the VALIDATION matrix.

## V02 storage-failure fixtures re-run + durability boundary — 2026-12-22

Read-only verification plus a documentation update on the current uncommitted
tree; no runtime source or artifact changed, no deployment, no commit.

The existing storage-failure fixtures were re-run: eight ENOSPC/EACCES
configuration-transaction cases (pepper and master-key rotation, first and
second target, fresh independent decrypting processes), plus
`private-atomic-file-errors`, `security-audit-errors`,
`writeblock-process-race` and `observability-sink-contract` — 32 tests passed in
5 files (8 + 4 + 8 + 1 + 11). Combined
with the earlier E18-STORAGE and E15-ROTATION SIGKILL evidence this
re-establishes the TS target-publication failure coverage on this tree.

New test-only evidence added the same day:

- `tests/integration/config-transaction-journal-failures.test.ts` simulates
  SQLITE_FULL at the journal statement boundary (a better-sqlite3 mock;
  `PRAGMA max_page_count` is not persistent across connections). Failure to
  persist the `prepared` intent leaves every target byte-identical, rolls the
  journal back and a retry commits; failure to record `committed` after file
  publication keeps the prepared intent and the next process rolls it forward.
  Two tests pass.
- `crates/memphis-operator/src/vault_snapshot.rs` adds a native I/O failure
  test: a journal directory path blocked by a regular file makes
  `VaultReadGuard::acquire` return the typed `OperatorError::Vault` with no
  panic and no published state; removing the blocker lets acquisition succeed.
  `cargo test -p memphis-operator --lib vault_snapshot`: 6 tests passed. On
  this path the native side writes only the SQLite journal files; state/entry
  publication is the TS path covered above.

The durability boundary is now declared in ARCHITECTURE.md ("Durability
boundary (V02)"), based on the inspected write paths: `writePrivateAtomicFile`
(private temp 0600 → file fsync → rename/link → directory fsync) is used by
vault-state persistence and configuration transactions; the journal commits
before target replacement; SQLite runs WAL with the default `synchronous=FULL`.
Process crash/SIGKILL, simulated ENOSPC/EACCES on target publication,
simulated SQLITE_FULL on the configuration journal and native journal-creation
I/O failure are covered. Host power loss, physical capacity exhaustion and
real disk-level ENOSPC are not claimed; V02 remains open for the remaining
acceptance.

## S1.4 reader inventory re-check + vault fixture run — 2026-12-22

Read-only re-check at the current uncommitted, mixed source tree. No source
change, deployment or commit was made by this pass.

A scan of non-test `src/**/*.ts` for direct `vault-state.json` /
`vault-entries.json` references found 90 references in 26 files. Every content
decode still goes through the shared readers: the Rust-backed
`vault_load_state` / `vault_parse_entries` contract (`rust-vault-adapter.ts`,
coded `VaultStateError` / `VaultEntryError`), `vault-entry-store.ts` (`readAll`
with fatal UTF-8 decode, `parseVaultEntries`, `withVaultReadSnapshot` pinning
selection and decryption to one configuration snapshot) and the
`vault-boundary.ts` facade used by CLI/HTTP/MCP/provider/boot surfaces. The
remaining references are path resolution, existence checks (doctor, first-run,
`config tools`, dotenv guard, `fs-permission` name checks), backup exclusions
and configuration-journal hashes. No ad-hoc JSON parsing of vault state or
entries was found. The HTTP vault routes reconstruct fixed failure messages via
`vaultFailure()`; the older note about arbitrary `error.message` there no longer
matches the source.

Fixtures executed on the same tree:

- TypeScript vault/credential/parity/snapshot group: 53 files, 356 tests passed
  (includes `vault-reader-surfaces`, `vault-state-parity`, `vault-entry-parity`,
  `vault-metadata-snapshot`, `native-vault-snapshot`, `vault-cache-lifecycle`,
  `vault-concurrent-init`, `vault-concurrent-writers`, `vault-rotation-crash`,
  `vault-pepper-cache-processes`, `vault-journal-migration`, `vault-journals`,
  `vault-master-key-rotate`, `vault-master-key-rotate-corruption`,
  `provider-vault-alias-parity`, `provider-vault-alias`, `credential-type-parity`,
  `vault-error-surfaces`, `vault-init-result`, `vault-setup-restore-guard`,
  `vault-provider-key.e2e`, `vault-routes.e2e`, `vault-boundary`,
  `runtime-config-snapshot`, `rust-vault-adapter`).
- Rust `cargo test -p memphis-vault`: 47 + 3 + 3 + 3 + 1 + 1 tests passed,
  0 failed (private target `.memphis-autonomy-main-target`).

This re-establishes the reader inventory and passing fixtures; it does not
close the gates. S1.4/S1.7 and V01–V04/V11 acceptance remain open (V02 open
disk-full/permission failure injection, V03 complete transport sentinel matrix,
V04 config-generation invalidation / external pepper rotation / alias parity at
one declared revision, the V01 config-surface reconciliation and the full V11
launch matrix).

## Setup and ordinary restore vault guard — 2026-11-17

Local source only. Setup and init template publication now use the configuration
journals and private atomic file publication. Force setup refuses detectable
vault data, and bootstrap refuses to mint a new pepper when a vault exists
without a matching dotenv configuration. Bootstrap preserves an existing agent
profile and does not print credential previews.

Ordinary backup restore refuses before swapping a target whose vault it could
remove or unpair. Those archives omit vault files. The existing blank-target
restore path remains available. Restore rejects non-round-trippable pepper
input and will not import secret assignments from a redacted config snapshot.

The isolated encrypted-v2 fixture exercises forced setup, the real init and
bootstrap entries with missing dotenv, and restore refusal. A fresh process
decrypts the test credential and derives the original DID from the recovered
seed. Dotenv, vault state, entries and DID remain byte-identical. Twenty-two
distinct targeted TypeScript tests and a shell bootstrap fixture passed. The
shell fixture stubbed npm build and service installation. This covers the
tested S1/V01 cases and a restore safety guard. Complete protected-set restore
(S4/V08–V09), deployment and release acceptance remain open.

## E18-LAUNCH-PATHS — deployed 2026-10-18

Codex implemented and self-reviewed the explicit runtime-root path fix. TS passed
launch cwd to the shared Rust path functions while native anchored relative data
paths on runtime root. The isolated launch fixture failed seven of eight cases
before the fix; the absolute-override case already passed. Data, chains and chain
path calls now use an explicit MEMPHIS_RUNTIME_ROOT, retaining cwd behavior when
no override is supplied. No persisted format or production Rust code changed.

51 TS tests in nine files passed, zero failed/skipped. All eight launch cases ran:
clean/inherited environments from home/Work/another project, explicit absolute
overrides across fresh starts, and a real transient user-systemd service. A guarded
native example and TS child read the same synthetic encrypted v2 credential and
compare paths, provenance and generation. Shadow cwd dotenv files are ignored;
fixture env/state/entries remain byte-identical. Child fixtures explicitly exit
after flushing; this is not finalizer-stress or host-reboot coverage.

Strict private TS build, scoped lint/format and Rust-example rustfmt passed. The
.mts helper was linted through stdin using a virtual .ts filename. Exactly one JS
artifact changed and was deployed; native artifacts stayed unchanged. Two starts
healthy, invalid chain blocks=0, doctor 47/13/0/requiredFailures0, TUI OK,
NRestarts0. MiniMax HTTP200/exact MEMPHIS_S1_LAUNCH_PATHS_OK. Final source,
protected-file, index and native comparisons passed; deployed JS matches the build.

Evidence/rollback: `/home/memphis/.memphis-backup-s1-launch-paths-_thxse11`,
verification-final.json and deploy.py --rollback. Restore this scope before
E18-INIT-RESULT and older scopes. No commit/push. This accepts local V11 launch
path cases; remaining memory and release gates are separate.

## E18-INIT-RESULT — deployed 2026-10-18

Codex implemented and self-reviewed the legacy initialization result boundary.
A synthetic compatibility bridge demonstrated private master_key_hash/error/nested
fields reaching the adapter, facade and HTTP success response. The new ten-case
fixture initially had nine failures and one pass. The adapter now validates public
version 1/2 and nonempty string identity, then constructs only {version, did}.
Malformed legacy output fails with the existing fixed initialization failure.
Private Rust serde payloads and persisted vault formats are unchanged.

69 TS tests in seven files passed, including all ten new cases, existing bridge,
double-init, boundary, HTTP and real CLI coverage. Strict TS build, scoped lint JSON
(two files, zero source errors/warnings), format and diff checks passed. One compiled
JS changed: infra/storage/rust-vault-adapter.js. The first preflight stopped before
service stop because it treated the existing ESLintIgnoreWarning as source output;
the replacement gate validates the structured ESLint report and retains the warning.

One JS artifact deployed; native unchanged. Two starts healthy, doctor 47/13/0,
requiredFailures=0, TUI OK, NRestarts=0. MiniMax HTTP200 and exact
MEMPHIS_S1_INIT_RESULT_OK. Source/protected/index/native hashes remained unchanged
through canary; deployed JS matches the verified build. No real vault initialization
or credential reset was used as a test. No commit/push.

Evidence/rollback: `/home/memphis/.memphis-backup-s1-init-result-48rmh49r`.
verification-final.json records the final proof; deploy.py --rollback restores the
single previous JS. Roll back this change before E18-NATIVE-DEBUG and older slices.
Full S1 acceptance is still open.


## E18-CLI-ERRORS — deployed 2026-10-18

Codex implemented and self-reviewed fixed public failures for secret add/get/list.
Known state/entry/bridge codes survive; arbitrary messages, nested causes and
getters do not. JSON failures are structured. Failed operations and missing get
return exit 1; successful empty lists remain exit 0. Existing critical exit status
and known hardening exits 101–103 survive. Authentication and required-argument
validation precede this operation mapper and retain their existing behavior.

37 TS tests in three files passed: 23 unit, five real child-process handler cases,
and nine shared reader cases. Child fixtures guard isolated paths before imports;
they establish only an in-memory session and do not change operator configuration.
They explicitly exit after flushing, so do not establish full launcher/finalizer
stress behavior. Strict typecheck/build, scoped lint/format and compiled comparison
passed; one CLI JS artifact deployed, native unchanged.

Two starts and an additional fresh restart were healthy; doctor 47 pass / 13 warn /
0 fail / 0 requiredFailures, TUI OK, NRestarts=0. MiniMax attempts were HTTP 500,
200, 200; both successful attempts returned the exact MEMPHIS_S1_CLI_ERRORS_OK
marker, including the first request after the additional restart. The initial 500
is retained; available journal metadata only says INTERNAL_ERROR. Its cause is
unconfirmed. This establishes a locally working deployment, not the full release
observation gate. Protected files, immediate predeploy index and native hashes
matched after canary. No commit/push.

Evidence and rollback: `/home/memphis/.memphis-backup-s1-cli-errors-kn75azc3`;
verification-final.json contains all three canary outcomes. Roll back CLI errors
before E18-READERS and earlier deployment slices.

## E18-NATIVE-DEBUG — deployed 2026-10-18

Codex implemented and self-reviewed ten explicit safe Debug projections in five
Rust files: embedding/operator configuration, secret view, vault configuration,
init request/result, store request, retrieve result, entry and recovery challenge.
Ten synthetic regression tests failed before and passed after the change.
Serde, Clone, Eq and intentional private payload access remain compatible; tests
check wire compatibility and recovery verification. No persisted credential format
was changed, and no active credential exposure is asserted.

The isolated offline full Rust workspace run passed 475 tests, with zero failures
and two ignored cases across 27 result reports. Rust sources and protected files
were unchanged. The Git index changed semantically during that run (50 paths;
author unknown); it was preserved, not restored. Thus cargo success is established,
but the combined workspace proof's index check failed. Before building, all Rust
source hashes still matched the tested snapshot. A fresh frozen acceptance captured
the current index and source state. Private NAPI/TUI/example build, typecheck and
577 TS tests in 86 files passed (zero failed/skipped). Rust sources, TS sources,
protected files and the fresh index baseline remained unchanged. The two ignored
Rust cases are a BASAL-dependent integration and an ignored documentation example.

Two native artifacts deployed, no JS change. Both service starts were healthy,
invalid chain blocks=0, doctor 47 pass / 13 warn / 0 fail / 0 requiredFailures,
TUI OK, NRestarts=0. MiniMax returned HTTP 200 and the exact
MEMPHIS_S1_NATIVE_DEBUG_OK marker. After canary, source/protected/index hashes
matched and both deployed native artifacts matched the tested private copies.
Scoped rustfmt passed for all five changed files. Full workspace formatting
still reports pre-existing differences outside this scope; the staged whitespace
check reports an existing AGENTS.md blank line at EOF. These are not claimed green.
No commit/push. Rollback: deploy.py --rollback in this scope; restore this pair
before rolling back CLI errors or earlier native/JS slices.

Evidence: `/home/memphis/.memphis-backup-s1-native-debug-4htu6p5v`.

## E18-READERS — deployed 2026-10-18

Codex implemented and self-reviewed consistent reader failure classification.
One encrypted fixture exercises named/raw/bounded facades, HTTP, CLI, MCP and a
fresh native Rust reader. Five initial cases failed while the readable case
passed; raw/HTTP/CLI lost the code already reported by Rust/named/MCP. A separate
missing-state case demonstrated bounded-use also losing it. The common facade now
reconstructs state/entry/bridge codes; raw/bounded failures carry errorCode, HTTP
maps it to code and CLI get --json returns structured read failures. MCP declares
its existing errorCode field. Unknown/tampered codes and nested context are not
published. Authorized readable exports intentionally preserve plaintext behavior.

75 distinct TS cases in eight files passed: 74 in the main run, plus the added
missing-stored-key case. The final nine-case fixture rerun overlaps eight earlier
cases; do not add 74+9. It also covers unsupported version/missing pepper, and
shows explicit supplied-entry decrypt still works when no stored key exists.
Native fixture calls are part of the TS cases, not new Rust unit-test counts.
Authorization is mocked for CLI/MCP in that fixture; separate policy suites remain
the authorization evidence. Five added unit cases cover state/entry/bridge/unknown/
tampered classification. Existing provider/wallet/config/managed-app tests passed.

Strict TS build, scoped lint/format/diff passed. Five JS artifacts deployed:
three functional (boundary, HTTP vault, CLI secret) and two comment-only (config
resolution/apps). AST equality and manual diff confirm comment-only changes; an
initial raw scanner comparison failed and is not acceptance evidence. The comments
now state that trusted callbacks can retain/return plaintext. MCP's type-only
change emits no JS delta. No native change. Two starts healthy, invalid=0; doctor
47/13/0, requiredFailures=0, TUI OK, NRestarts=0. MiniMax HTTP 200 and exact
MEMPHIS_S1_4_READERS_OK. Protected files, predeploy index and native hashes unchanged
through canary. No commit/push. This scope did not yet change CLI exit status.

Evidence/rollback: `/home/memphis/.memphis-backup-s1-reader-surfaces-ftm_zdu0`. Roll back readers before atomic/HTTP-audit/H3/wallet/
earlier audit/aliases/cache. See the [reader inventory](S1-CREDENTIAL-READERS.md).
Full S1.4/S1.7 and V01–V04/V11 acceptance remain open.

## E18-ATOMIC — deployed 2026-10-18

Codex implemented and self-reviewed private atomic-write cleanup diagnostics.
Three failing regressions exposed raw unlink exception/path warnings and a
secondary descriptor close error replacing the original write failure. Cleanup
now preserves the primary failure, emits only fixed operation/errno, and tolerates
a warning-write exception. The common closed errno helper is reused by the audit
recorder without invoking getters; no credential lifecycle or crypto format change.
A failed unlink leaves its private temporary for recovery; no cleanup success is
invented. The descriptor-close fixture really closes the fd before forcing EIO.

51 distinct TS tests in six files passed, including both encrypted rotations,
publication failures, fresh recovery processes, HTTP readers and audit getter/proxy
cases. The earlier 37 cases overlap; the additional fourth atomic case forces
stderr failure. Lint initially required import ordering; an extra blank left by
eslint --fix failed the format preflight BEFORE service stop/artifact mutation.
Prettier, final scoped lint/format, strict TS rebuild and source-hash refresh passed.
Deployed private-atomic-file.js, security-audit.js and new io-error-code.js; rollback
installs/restores importers before removing the new helper. No native changes.

Two starts healthy, invalid=0; doctor 47/13/0, requiredFailures=0, TUI OK,
NRestarts=0. MiniMax HTTP 200 and exact MEMPHIS_S1_7_ATOMIC_OK. Protected files,
predeploy index and NAPI/TUI hashes unchanged through canary. No commit/push.
Evidence/rollback: `/home/memphis/.memphis-backup-s1-atomic-errors-50z0o5x6`. Roll back atomic before HTTP/audit, H3, wallet, earlier
audit, aliases and cache. Full S1 and durability/power-loss gates remain open.

## E18-HTTP-AUDIT — deployed 2026-10-18

Codex implemented and self-reviewed safe HTTP vault error projections and recorder
stderr. Init/encrypt/decrypt/entries use fixed fallback errors; state/entry/bridge
codes are reconstructed from known classes. Already-initialized errors retain 409
and a fixed preservation message. Validation audit exceptions are wrapped without
the original cause, protecting Fastify's default response and logger too.
Recorder write/rotation warnings expose only whitelisted errno or AUDIT_WRITE_FAILED,
never the exception message/cause/action/path. Its existing best-effort behavior
remains: ordinary I/O failures are swallowed after a warning. The transport tests
force an unexpected dependency exception; they do not establish ordinary append
failures propagating to HTTP. All sentinel values are synthetic.

69 distinct TS tests in ten files passed (45 transport/boundary/audit/route; 24
policy/auth/double-init). Earlier 20/41 runs overlap. Six initial HTTP assertions,
a separate metadata response/log check, three invalid-payload logger fixtures and
six recorder stderr cases reproduced the gaps before their fixes. Getter/proxy
cases guard error inspection. Initial lint found one import-order issue; fixed,
then final scoped lint/format/diff passed. Strict TS build passed. Two JS artifacts
only (HTTP vault routes, security-audit), no native change. Two starts healthy,
invalid=0; doctor 47/13/0, requiredFailures=0, TUI OK, NRestarts=0. MiniMax chat
HTTP 200 and exact MEMPHIS_S1_7_HTTP_AUDIT_OK. Protected files and immediate
predeploy index unchanged through canary. No commit/push.

Evidence/rollback: `/home/memphis/.memphis-backup-s1-vault-http-zcnc_r3w`. Roll back HTTP/audit before H3/wallet/audit/aliases/cache.
S1.7 and full S1 acceptance remain open. A further isolated regression found raw
private-atomic cleanup warnings and a secondary close error replacing a primary
write error; that next scope is not included in this deployed artifact set.

## E18-H3 — deployed 2026-10-18

Codex implemented and self-reviewed a further S1.7 public-output fix. H3 no longer
returns provider error bodies, network exception text or arbitrary nested response
data. Public task ID/status/HTTPS video URL remain, including a compatibility data
field containing only those metadata. It rejects userinfo/non-HTTPS URLs and known
credential echoes in allowed fields (raw, common encodings, SHA-256 and selected
16-character fragments). This is a bounded guard, not proof against arbitrary
transforms. Requests reject redirects and retain the dedicated video credential;
chat credentials are not a fallback. Error bodies are cancelled without publication.

33 distinct TS tests passed: 21 H3 and 12 registry. Fourteen initial contract
assertions failed before the fix (not fourteen distinct secret disclosures).
Coverage includes nested/raw/HTTP failure sentinels, successful metadata projection,
allowed-field echoes, malformed responses, missing credential and actual timer-driven
abort. Earlier 29-test run overlaps the final total. Strict TS build, scoped lint,
format and diff checks passed. Only mcp/tools/minimax-h3.js deployed; no native
artifact changed. Two starts healthy, invalid=0; doctor 47/13/0, requiredFailures=0,
TUI OK, NRestarts=0. MiniMax chat HTTP 200 and exact MEMPHIS_S1_7_H3_OK; no paid
H3 generation or real video API call was performed. Protected files and immediate
predeploy index unchanged through the canary. No commit/push.

Evidence/rollback: `/home/memphis/.memphis-backup-s1-h3-gdz4mucv`. Roll back H3 before wallet/audit/aliases/cache.
S1.7 remains open: complete remaining transport sentinel inventory; HTTP vault
catch blocks still expose arbitrary error.message if an unexpected dependency
(such as audit persistence) throws beyond the safe facade.

## E18-STORAGE — verified 2026-10-18

Codex added and self-reviewed V02 publication-failure acceptance on isolated,
actually encrypted v2 fixtures. Eight cases cover pepper/master-key rotation,
first/second target, simulated ENOSPC after a partial temporary write and actual
EACCES on an unwritable directory as the unprivileged user. Failed targets keep
the original bytes and temporary files are removed. Two fresh processes per case
recover the journal and independently decrypt the credential; the second recovery
is a no-op. DID bytes remain unchanged; pepper-only rotation preserves entry bytes.
The fixtures never point at the operator vault. Permission cases explicitly skip
on root/Windows, where chmod would not establish the same denial; none skipped here.

26 distinct TS tests passed across the new fixture (8) and existing configuration
transactions (18). The final portable fixture rerun passed all eight; it overlaps
the earlier total. Scoped lint and formatting passed. Protected hashes and index
unchanged. No runtime source/artifact changes or deployment; current service stays
on E18-WALLET. Evidence: `/home/memphis/.memphis-backup-s1-storage-faults-u3_7bipj`.

This adds TS target-publication failure evidence to V02. It does not establish
physical disk capacity exhaustion, SQLite journal ENOSPC, native publication I/O
fault injection, fsync/power-loss behavior or full S1 acceptance. Retain the earlier
SIGKILL and cross-process recovery evidence separately; do not add overlapping
suite counts as unique coverage. No commit/push.

## E18-WALLET — deployed 2026-10-18

Codex implemented and self-reviewed a further S1.7 slice. Wallet signing now
projects vault/signer failures to fixed public messages, omits private seed
lengths, and zeroizes decoded seed/PKCS#8 buffers in finally. Public signatures,
public keys and signed-message hashes keep their documented meaning. The trusted
vault callback contract is unchanged. No real transaction was signed for testing.

Four added sentinel cases failed before the fix; all 16 tests across wallet-sign
and the independent-reference fixture passed afterward. Strict TS build, scoped
lint/format and diff checks passed. Compiled comparison selected exactly
mcp/tools/wallet-sign.js; no native artifact changed. Both service starts healthy,
invalid=0; doctor 47 pass / 13 warn / 0 fail / zero required failures, TUI OK,
NRestarts=0. MiniMax HTTP 200 and exact MEMPHIS_S1_7_WALLET_OK. Protected files
and the immediate predeploy index stayed unchanged through the canary.
Evidence/rollback: `/home/memphis/.memphis-backup-s1-wallet-uc49tyxh`. Roll back wallet before audit/alias/cache artifacts.
No commit/push. Full S1.7 remains open for H3 and the complete public sentinel matrix.

## E18-PROSE — local triage 2026-10-18

Codex inspected current files, staged blobs and 1,322 locally reachable commits.
No checked active credential candidate matched. The maintained AGENTS.md notice
and only its staged notice were sanitized; all other staged entries and existing
staged AGENTS content outside that notice were preserved. This intentional index
mutation occurred after the E18-WALLET canary/index check. No history rewrite,
active credential rotation, commit or push. Current Synjar account status and
remote visibility are not independently verified; the old rotation claim stays
dated. See the [sanitized record](../../postmortems/2026-10-18-credential-prose-triage.md)
and private evidence `/home/memphis/.memphis-backup-s1-prose-w34xnvt2`.
The final scan passed: 2,237 current files, 2,232 index text blobs and 918,223
patch lines; zero active credential matches or current worktree/index findings.
Six historical patch occurrences remain classified privately. S1.8 local triage
is accepted, without claiming remote history cleanup or current account validity.

## E18-AUDIT — deployed 2026-10-18

Partial S1.7 and a reopened S1.2 reload guard are locally deployed. Audit fields
now use fixed classifications, typed counters/flags and validated IP addresses.
Initialization and CLI master-key rotation expose fixed errors without raw causes;
native ProviderRuntime Debug excludes credentials and configuration values.
Config output masks unknown values and URL credentials/query/fragment, including
malformed URL fields. Generic reload rejects a changed pepper even with allowCold;
public hook failures expose CONFIG_HOOK_FAILED and rejected reloads report zero
applied changes. The pepper was already classified secret; the earlier suspicion
about that classification was disproved and did not motivate a registry change.

119 distinct TS cases across 19 files and one Rust Debug sentinel passed.
One integration expected the former raw hook exception; its updated safe-code
assertion passed on rerun. Counts exclude overlapping reruns. Strict TS build,
native TUI build, scoped lint, formatting and diff checks passed. Five JS files
and TUI were deployed while stopped; NAPI and the vault format stayed unchanged.
Both starts healthy, invalid=0; doctor 47 pass / 13 warn / 0 fail / zero required
failures; TUI OK, active service, NRestarts=0. Real MiniMax returned HTTP 200,
providerUsed=minimax and exact MEMPHIS_S1_7_AUDIT_OK. Protected files and the
immediate predeploy index stayed unchanged after the canary. No commit/push.

Evidence/rollback: `/home/memphis/.memphis-backup-s1-audit-rfqhtiue`.
Rollback this scope before E18-ALIASES and E18-CACHE. S1.7 remains open: legacy
wallet/H3 public error/result surfaces still need review and synthetic sentinels.
The trusted callback may return/throw its input; safe projection belongs at each
public boundary. S1.8 prose/history triage and full sprint/release gates remain open.

## E18-ALIASES — deployed 2026-10-18

Codex implemented and self-reviewed S1.6 after E18-CACHE. One shared JSON fixture
covers MiniMax, DeepSeek, GLM and Anthropic across default/custom references,
padding, replacement, removal, corrupt latest entries and explicit plaintext use.
Native now trims references, rejects implicit plaintext fallback when the selected
entry is missing, and preserves its existing OAuth-refresh-token restriction after
normalization. Missing Anthropic credentials no longer report configured=true.
TS conflict diagnostics distinguish an unreadable credential from a missing entry.

43 TS tests in five files and ten Rust selector tests passed. Regressions exposed
three gaps; the initial failing/poisoned runs are retained separately. Strict TS
build, native TUI build, scoped lint, formatting and diff checks passed. Deployed
only providers/index.js and TUI while stopped; NAPI/storage format unchanged.
Both starts healthy, invalid=0; doctor 47 pass / 13 warn / 0 fail / 0 required
failures; TUI OK; active service, NRestarts=0. Real MiniMax returned HTTP 200 and
exact `MEMPHIS_S1_6_ALIAS_OK`. Protected hashes and the immediate predeploy index
stayed unchanged after the canary. No commit/push; mixed work remains preserved.

Evidence/rollback: `/home/memphis/.memphis-backup-s1-alias-l_m43f6t`.
Rollback newer alias artifacts before the earlier cache set. S1.6 locally accepted;
S1.4, S1.7–S1.8 and full sprint/release gates remain open.

## E18-CACHE — deployed 2026-10-18

Codex implemented and self-reviewed S1.5 plus the remaining metadata publication
bug in S1.4. Base HEAD remains `10fac3d8`; this slice is locally deployed and
uncommitted. The preserved mixed checkout is the build input; independent review
and a clean release revision are not claimed.

- TS immediately zeroizes/evicts its derived key after accepted reloads and
  invalidates on state/config identity changes or failed loads. No-op, rejected
  and dry-run reloads keep it. Native retains one SHA-256-identified generation;
  `Vault::drop` zeroizes the key. Entries are reread instead of caching plaintext.
- Native now captures state under the journals, derives outside the locks and
  checks identity again before entry selection/decryption. The two warm-reader
  regression exposed a lock timeout in the initial implementation; fixed.
- List/latest/metadata/startup readers recover a pending publication before
  interpreting the entry set as empty. Four failing regressions now pass.
- ARCHITECTURE records the pivot from a proposed shared numeric counter to
  persisted byte identity plus an explicit process-local epoch. External pepper
  rotation requires restart; an explicit stale env override is not overwritten.

Validation: **99 distinct TS tests across 16 files** (23 lifecycle/config;
69 surfaces, including one isolated successful retry after an overloaded-run
30 s timeout; 7 process snapshots/races). **187 distinct Rust tests** (51 vault,
135 operator in a complete package run, plus one added entry-cache test); one
BASAL-dependent case ignored. These are affected suites, not the full TS suite
or Rust workspace. Earlier fixture/failure logs remain retained. Typecheck,
TS/NAPI/TUI builds, changed-file lint/format and diff checks passed. The tested
NAPI equals the final artifact byte for byte.

Three JS artifacts (hot-reload, rust-vault-adapter, vault-entry-store), NAPI and
TUI were replaced while stopped. Both starts were healthy, chain invalid=0;
after the second start doctor **46 pass / 14 warn / 0 fail / 0 required failures**,
TUI ok=true and NRestarts=0. The additional warning versus October 17 is optional
GLM connectivity. MiniMax returned HTTP 200, providerUsed=minimax and the exact
`MEMPHIS_S1_5_CACHE_OK` marker. Protected dotenv/vault/DID hashes stayed unchanged.
The index immediately before deployment stayed byte-identical through the canary;
an earlier index change was preserved separately rather than reset.

Private evidence and complete artifact rollback:
`/home/memphis/.memphis-backup-s1-cache-hhvr3j_t` (`verification-final.json`,
source hashes, test logs, old/new artifacts, `deploy.py --rollback`). No commit
or push. S1.5 is accepted in the recorded contract. Full S1 and release gates
remain open. Next: S1.6 alias/fallback parity; native currently permits a missing
explicit vault reference to fall back to plaintext while TS reports conflict.

## Earlier execution status — reconciled 2026-10-17

Implementation is authorized. The local recovery and successive S1 slices are
running; S1–S9 are not accepted as complete. The active backlog is
[SPRINTS.md](SPRINTS.md#s1-completion-queue), and the acceptance gaps are recorded
in [VALIDATION.md](VALIDATION.md#earlier-acceptance-status--2026-10-17).
The detailed [handoff](../../../notes/next-session-memphis-recovery-2026-10-14.md)
retains commands, failure explanations and private artifact locations.

The source baseline is `10fac3d81901892001d8634c754e42a333659fca` on
`fix/embed-persistence-and-chain-parse`. That selected vault/config/reader commit
was pushed to `elathoxu-crypto/memphis-fork` on October 17. The current deployed
build also includes local work. In particular, E17-SNAPSHOT is deployed but
uncommitted. Earlier staged and unstaged work is still mixed and must be preserved;
the whole checkout must not be described as that single commit.

| Evidence ID     | Verified scope                                                                                                                                                                 | Acceptance limit / reference                                                                                                          |
| --------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------- |
| E15-RECOVERY    | Matching state/pepper restored while retaining entries, DID and memory; test paths isolated; TS/Rust artifacts deployed.                                                       | [Isolation postmortem](../../postmortems/2026-10-15-vault-test-isolation.md). No host reboot or complete recovery-release acceptance. |
| E15-ROTATION    | Journal validation and six real encrypted pepper/master-key SIGKILL cases, fresh-process recovery and repeated startup.                                                        | Commits `96cd41c7` / `3501e68d`; V02 still needs disk-full/permission evidence.                                                       |
| E15-CONCURRENCY | Serialized entry writes, native read snapshots and initialization; stale writes rejected, interrupted init recoverable.                                                        | Commits `0cb8869d`, `67541c0e`, `0863ec21`; no full S1 cache/config acceptance implied.                                               |
| E16-CONFIG      | Shared current/legacy journal selection, pepper mutation guard under locks, path provenance, launcher/native agreement and bootstrap/reload generation lifecycle.              | Handoff sections dated October 16. The numeric generation remains process-local; S1.5/V11 must address cross-process semantics.       |
| E17-READERS     | Shared Rust v1/v2 state parser and entry selection/decoding; TS/NAPI/native parity, safe error codes, legacy tags/metadata, corrupt-store refusal.                             | Handoff reader sections; selected changes included in `10fac3d8`. Remaining facade/cache gates stay open.                             |
| E17-SNAPSHOT    | By-key secret reads, bounded use and boot integrity probe select and decrypt one recovered state/entry generation. Two new process races cover concurrent master-key rotation. | Latest local deployment, detailed below; raw-entry/metadata and full cross-surface acceptance remain to reconcile.                    |

### E17-SNAPSHOT verification and deployment

- 76 distinct TS tests in nine files passed in strict mode: 70 in the surfaces
  run, the corrected single authentication-timeout case, and five process tests.
  The initial failed runs are retained in the evidence directory. The test mock
  hoisting error was corrected; reader/writer fixtures now seed synthetic state
  while retaining real native crypto; the multiple-KDF authentication case has
  a 90-second bound. No whole-suite or new Rust-suite claim is made.
- Typecheck, TS build, changed-file lint, formatting and diff checks passed.
  The compiled delta was exactly `infra/storage/rust-vault-adapter.js`,
  `infra/storage/vault-entry-store.js` and `security/vault-boundary.js`.
  Native artifacts were unchanged.
- Two controlled service starts returned healthy. After the second: doctor
  47 pass / 13 warn / 0 fail / 0 required failures; native TUI `ok=true`;
  service active and `NRestarts=0`; MiniMax HTTP 200 with the exact requested
  `MEMPHIS_S1_4_SNAPSHOT_OK` marker.
- Configuration, vault state/entries and DID hashes stayed unchanged after the
  canary. The original Git index was preserved. No commit or push for this slice.

Private evidence and rollback files:
`/home/memphis/.memphis-backup-credential-snapshot-vfpr6y2u`.
`source-hashes.json`, `compiled-changes.json`, `verification-final.json`,
`verification-deployed.json`, `tests-*.log` and `changes.patch` identify the
verified scope. `dist-before/` contains the three replaced artifacts. Revert
those artifacts together with the service stopped if needed; retain current
vault/configuration data. Do not replace unrelated build files from an older
full-tree backup.

### Planning reconciliation — 2026-10-17

Codex reconciled README, SPRINTS, EXECUTION, VALIDATION and ARCHITECTURE with the
handoff and saved reports. Read-only live check: active/running, `NRestarts=0`,
API healthy, chain integrity ready with zero invalid blocks. Synjar at port 6200
was unavailable. This reconciliation adds no runtime implementation, deployment,
test-suite run or acceptance closure. Formatting, local links and document
consistency are checked separately from runtime acceptance. The original index
is preserved.

The immediate sequence is remaining S1.4 acceptance → S1.5 cache/config lifecycle
→ S1.6 alias parity → S1.7/S1.8 output/history handling → V01–V04/V11 sign-off.
Then continue S2 → S4 → S3 → S5 → S6 → S7 → S8 → S9. Existing partial patches
must be reviewed and reused before new implementations are added.

## Historical execution records

The entries below describe their recorded dates. Statements that code did not
compile, that a daemon predated a patch, or that a later-implemented feature was
missing must not override the current status above.

## Concurrent initialization — 2026-10-15

Commit `0863ec21` serializes vault initialization with the configuration journal
and rejects unreadable state or orphaned/malformed entries. A real two-process
regression reproduced double success before the fix; the corrected case preserves
the first key and decrypts its entry from a fresh process. SIGKILL before
publication permits a subsequent successful initialization.

Strict Vitest: 114 tests in 19 files passed. Typecheck, TypeScript build and
changed-code formatting passed; full lint: zero errors, three warnings. The built
adapter was the only changed deployment artifact. Following local deployment
and restart: API healthy, 79 checked blocks, zero invalid, NRestarts=0; MiniMax
HTTP 200 with the requested marker; native TUI preflight passed without snapshot
errors; doctor 46 pass / 14 warn / 0 fail. The additional optional warning versus
the previous check is query latency (1.995 ms, target below 1 ms). Protected env,
vault and DID hashes and unrelated Git index entries were unchanged. No push.

Evidence and previous dist: `/home/memphis/.memphis-backup-vault-init-dwh11_25`.
Shared journal selection/config provenance across standalone launches and full
S1 acceptance remain open. Earlier observations below are historical.

Implementation started on operator request. This is a working record, not a release declaration. The original acceptance gates remain authoritative. Changes are in the shared checkout, alongside previously existing changes; no deployment, commit or release has been performed for these patches.

## Initial slices under validation — historical October 12 inventory

- S1: initialized-vault pepper guard for generic config set/unset; custom provider vault references; distinct missing/decrypt-error results; private atomic configuration writes; canonical explicit env path for enrollment/rotation; cache invalidation on vault path, encrypted file content and pepper; fixed audit field allowlist, no new plaintext hashes; correct trusted-callback documentation.
- S2: derive all 22 native tool policies from actual catalog/dispatch; require shared registry or explicit native-only metadata; reject unclassified additions and unknown tool execution; remove blanket global-tier escalation advice.
- S4: isolated extraction drill with actual chain/hash and SQLite integrity validation; reject archive links/special files; preserve previous archives after a failed drill; persist scheduler backup evidence and recognize the cron authority; failed drill marks cron execution failed.
- S5: stored operator recovery configuration recognized without plaintext env answers; shared scheduler status vocabulary including pending/running/skipped/timed_out.

## Initial verification — historical October 12 results

- TypeScript typecheck passed after initial S1/S2 patches; re-run required after later edits.
- Initial vault/config/provider suites passed. Added sentinel, alias, cache and generic-write regression tests.
- Native shared tool-tier regression passed after compiling memphis-operator.
- Backup content drill: valid archive passes, checksum-valid corrupt SQLite fails, source remains unchanged. Existing scheduled backup unit tests passed before state-persistence changes.
- Recovery configuration/status contract tests passed.

## Initial remaining gates — historical, superseded by the current queue

S1 is not complete: recoverable multi-file rotation, shared Rust credential facade and cross-surface config generations still require implementation and fault-injection tests. S2 is not complete: explicit subject/session grants and generated full interface metadata remain. S3 and S6–S9 have not been completed. S4 still requires consistent complete snapshots, protected credential bundles and full restoration of identity/credentials. S5 still requires canonical embedding metadata and complete diagnostic service extraction.

No claim is made for a reboot, VM installation, full restoration, production canary, 50% token reduction, or completion of any S1–S9 sprint.

## Handoff note for the next session (2026-10-12, written by Memphis)

Read-only review of the working tree. No code was changed. The four points below
were measured on this host at 2026-10-12 20:44 CEST. None of them appear in
AUDIT.md, ARCHITECTURE.md or SPRINTS.md.

### 1. TypeScript does not currently compile

```
npx tsc --noEmit -p tsconfig.json
src/providers/diagnostics.ts(51,127): error TS2322:
  Type 'ProviderProbeResult' is not assignable to type 'Record<string, unknown>'
```

One error, in `finish()`, which passes `details: result` to
`writeSecurityAudit`. `ProviderProbeResult` has no index signature. The "typecheck
passed" line under "Verification so far" was true of the moment it describes and
is no longer true of the current tree. Everything from S1/S3 sits behind that
import, so nothing downstream typechecks either.

### 2. The running daemon predates every change from this session

| Artifact                                   | Timestamp        |
| ------------------------------------------ | ---------------- |
| `dist/index.js`                            | 2026-10-12 01:09 |
| newest `src/**/*.ts`                       | 2026-10-12 19:50 |
| `memphis.service` `ExecMainStartTimestamp` | 2026-10-12 12:18 |

The service answering on `127.0.0.1:3000` runs a build roughly 19 hours older than
the current source. `writePrivateAtomicFile`, `ProviderHttpError`, the pepper
guard and the audit allowlist have never been executed by the service. That is not
a defect in them — it is why this document makes no runtime claim about the
current tree. The first restart after a successful build is where that becomes
observable, and S0's history says a stale in-memory cache can hide exactly this
class of problem until restart.

### 3. `crates/memphis-operator/src/context.rs` needs a second look before S6.5 counts as done

`provider_context()` replaces a duplicate `memphis_code_read` / `grep` / `glob` /
`chain_query` / `recall` / `search` result over 1024 bytes with:

```
[Exact duplicate read result. Full identical content retained at tool_call_id=<id>.]
```

The most recent occurrence keeps its full body, so the unit test passes and the
lossless claim holds for the window exactly as supplied. The open question is what
happens when the retained occurrence is no longer in that window: native chat holds
up to 10,000 messages and compaction is a separate TS path. A pointer to a
`tool_call_id` that has been compacted away reads as recoverable but is not, and
fails silently. Worth settling against the S6.3 compaction path before the 50%
input-token target is treated as met, and worth naming the authoritative
occurrence in the tool result itself.

### 4. `memphis_vault_list` is classified tier 0

`src/gateway/native-tool-policy.ts` gives it `tier: 0, capabilities: ['read']`. Its
arm calls `runtime.snapshot()` → `load_vault_summary()`, which reads state but does
not decrypt; `credential.probe` is the operation that runs Argon2id (65 MiB, three
passes) per call. Tier 0 therefore means "no authorization" for the cheap call,
while the expensive one has no native arm yet. ARCHITECTURE.md already separates
`credential.inspect`, `credential.probe` and `provider.probe` — when S3.1 lands,
confirm the tier that arrives with each instead of inheriting tier 0 from the
inspect operation.

### Also worth noting

- 75 changed paths, no commit. The staged/unstaged/untracked split is mixed, and
  `null` — an empty 0-byte file — is staged. README.md rule 2 asks for a baseline
  commit and a named owner for pre-existing changes before code work starts; that
  has not happened, so `git checkout .` would discard roughly 1,900 lines of
  uncommitted work. A WIP commit costs nothing and stays reversible.
- `memphis_vault_list` is the one native tool absent from `TOOL_REGISTRY`;
  `NATIVE_ONLY_TOOL_POLICY` is the right home for it, and deriving policy from
  actual catalog and dispatch beats the old hand-maintained ten-name list.
- The F09 fix (`vaultRef` instead of `mapping.vaultKey`) and `ProviderHttpError`
  are genuine improvements. Both are currently unreachable from the running service
  for the reason in point 2.
- Reviewing the S3 response shape against the ARCHITECTURE DTO: the current
  `provider.probe` returns the right outcomes and the right redirect and quota
  handling, and drops the credential-derived length, prefix, suffix and plaintext
  hash that the earlier proposal carried. That part of ARCHITECTURE.md is
  implemented as written.

## Recovery deployment — 2026-10-15

See [updated handoff](../../../notes/next-session-memphis-recovery-2026-10-14.md)
and [postmortem](../../postmortems/2026-10-15-vault-test-isolation.md).
TypeScript/Rust builds and targeted lint passed; 202 TS tests and 444 Rust tests
passed, two Rust tests ignored. Local artifacts deployed with rollback copies.
Doctor: 47 pass / 13 warn / 0 fail. TUI preflight passed. API healthy and existing
chain integrity ready (78 checked, zero invalid). Full TS suite, host reboot and
S1–S9 acceptance remain outstanding. Existing mixed staged work was preserved;
no commit or push was made during recovery.

## Encrypted rotation recovery — 2026-10-15 continuation

Commit `3501e68d`: actual pepper/master-key operations recover after SIGKILL
before and after target publication using the native encryption bridge. Six
crash scenarios and 52 adjacent regressions passed. TypeScript build and full
lint passed (three lint warnings). Deployed with rollback artifacts in
`/home/memphis/.memphis-backup-rotation-lsb_tw25`. After restart: API healthy,
79 checked blocks / zero invalid, real MiniMax HTTP 200, TUI preflight passed,
doctor 47 pass / 13 warn / zero fail. Live dotenv, vault and DID hashes unchanged.
S1 still needs concurrent lifecycle writers and native/TS config/cache review;
no power-loss or host-reboot acceptance is claimed.

## Concurrent entry writes — 2026-10-15

Commit `0cb8869d` rejects pre-rotation ciphertext at save, serializes append/delete
with rotation and prevents malformed entry JSON from being overwritten. The
stale-entry regression failed before the patch and passed after it. 108 tests
in 17 files passed, including native multiprocess writers and crash recovery.
Build and full lint passed (three warnings); deployed and restarted. API,
MiniMax, doctor and TUI passed. Live config, vault and DID hashes unchanged.
Remaining S1 gates include native read snapshots, consistent journal/config
selection and concurrent initialization. See the updated recovery handoff.

## Native vault snapshots — 2026-10-15

Commit `67541c0e` adds shared-journal coordination to Rust secret, provider and
metadata reads, explicit pending-recovery errors, and pinned dotenv selection
in the TUI launcher. Cross-process regression reproduced mixed-generation
decryption failure before the patch. Two TS/Rust process tests and six launcher
tests pass; full Rust workspace: 447 passed, two ignored. Rust/TS builds and
full lint pass (three lint warnings). Deployed native TUI and dist; new preflight,
doctor, API and live MiniMax passed. Existing interactive TUI sessions were not
terminated. Runtime env, vault and DID hashes unchanged. Recovery artifacts:
`/home/memphis/.memphis-backup-native-vault-kr32jwxf`.
The commit excludes pre-existing staged embedding/launcher changes. Standalone
configuration discovery and concurrent initialization remain S1 follow-ups.
