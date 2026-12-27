# S4 recovery hardening — 2026-12-23 (Mavis, reviewed checkpoint)

**Scope:** hardening only, inside S4 recovery files owned by this workstream. No production
cutover/restore, no service restart, no deploy, no commit, no push, no live data, no real
credential or existing archive was accessed. Ogar-owned production cutover, conversation
cutover, writer-admission and E14/E15 work was left untouched. Prior S4 P0 work by the other
agents (protected credential package v2, isolated-only restore, soul-policy exclusion,
authenticated retention allowlist) was preserved while extending the shared recovery files.

Base: dirty `feat/native-brave-search`, HEAD `7a5f7512b7391e5f07351da79bd16656b55df604`. All
tests use fresh synthetic fixtures under isolated `HOME`/`MEMPHIS_HOME`/`TMPDIR`/SQLite
paths; no real vault, database, archive, service or provider was used.

## Hardening implemented

1. **Authenticated verification evidence (P1, storage tamper).**
   `scripts/recovery-auth.mjs` adds a domain-separated scrypt-HMAC-SHA256 authentication
   (`memphis-backup-verification-auth-v1`, fixed scrypt parameters, fresh random salt) keyed
   by the external vault pepper — the same external recovery material already required by
   the protected credential package. The complete verification record (archive basename and
   digest, format, counts, identity, credential recovery state, watermark) is bound.
   - `writeVerificationSidecar` attaches the tag when a usable pepper is supplied.
   - CLI `createBackup` now records the verification sidecar for the **final** archive name
     after its own successful drill, so retention recognizes the published archive as
     verified (previously only the scheduled/runner path recorded it). The record is
     authenticated when `MEMPHIS_VAULT_PEPPER` is present in the process environment.
   - `scripts/recovery-retention.mjs` verifies the tag in constant time. With a pepper
     available: a valid authenticated record is trusted; an invalid tag is protected and
     never selected; an unauthenticated legacy record can never displace an authenticated
     one (it still protects the newest archive of a class that has no authenticated evidence
     at all, for pre-upgrade media). Without a pepper, keyed records are protected but never
     selected as trusted.
   - The standalone runner authenticates evidence when `MEMPHIS_VAULT_PEPPER` is present in
     its environment; its existing no-secret default behavior is unchanged.
2. **Publication ordering, durability and shared lock (P1).**
   - `scripts/recovery-lock.mjs` provides a shared exclusive owner-only backup-directory
     lock (exclusive `mkdir`, random owner token, stale-lock recovery guarded by liveness and
     token check). CLI `createBackup` and `cleanBackups` run under this lock; the standalone
     runner locks its publish/cleanup section too.
   - CLI publication writes sidecars before the archive rename and fsyncs the backup
     directory after publication; sidecar/credential-package writes flush their data; the
     credential package publication also syncs the staged directory and the target/parent
     directories after its single rename (post-rename sync failure reports uncertainty and
     preserves the complete output).
   - `cleanBackups` recomputes the protected set immediately before each unlink, so new
     verification evidence or a recovery-set marker appearing after planning prevents that
     deletion. `onBeforeRemove` is an internal deterministic test hook only.
3. **Bounded, no-follow reads (P1/P2 path races).**
   - `scripts/recovery-archive.mjs` reads the archive, manifest, placement document, chain
     blocks, index files and source inventory through an opened descriptor with
     `O_NOFOLLOW | O_NONBLOCK`, regular-file and link-count checks, size limits and a
     size-change check during the read. Symlinks, FIFOs and oversized archives are rejected
     without following or blocking; source inventory hashing is streaming (no full-file
     allocation).
   - `credential-package.ts` bounded the paired-archive hash (1 GiB limit, growth/shrink
     rejection) and bounds package directory enumeration with `opendirSync`.
   - `sha256ForFile` in the CLI and `sha256` in the runner are bounded streaming hashes.
4. **Watermark fail-closed and full chain digest (P1 completeness).**
   `captureRecoveryWatermark` now records a `blocksDigest` over every chain block content
   digest (not only the head hash), refuses linked chain/embedding entries, and fails closed
   on unreadable directories/files instead of recording an empty or `"unreadable"`
   generation. This detects a rewritten older block when the manifest watermark was not
   regenerated.
5. **Drill audit isolation (P2).**
   Credential verification inside the isolated drill passes `suppressAudit: true` to the
   protected-package verification/restore path, so a pure drill no longer appends to the
   live security-audit log. Explicit `verify-credentials`, `export-credentials` and
   non-drill verification keep their intentional audit event. The in-process network guard
   remains a scoped API guard, not an OS-level egress sandbox.

## Changed paths

- `scripts/recovery-auth.mjs`, `scripts/recovery-auth.d.mts` (new)
- `scripts/recovery-lock.mjs`, `scripts/recovery-lock.d.mts` (new)
- `scripts/recovery-retention.mjs`, `scripts/recovery-retention.d.mts`
- `scripts/recovery-format.mjs`, `scripts/recovery-format.d.mts`
- `scripts/recovery-archive.mjs`
- `scripts/scheduled-backup-runner.mjs`
- `src/infra/backup/sidecars.ts`
- `src/infra/backup/credential-package.ts`
- `src/infra/cli/commands/backup.ts`
- `tests/integration/backup-recovery-hardening.test.ts` (new, 10 tests)
- `tests/backup.test.ts` (retention expectation aligned with protected per-class verified
  archives; still 4 tests)
- `package.json`, `knip.json` (package the two new helper modules; ignore their `.d.mts`)

## Commands and actual results

Isolated fixture environment for every Vitest run (fresh per command):

```sh
t=$(mktemp -d /tmp/mavis-s4-*-XXXXXX)
mkdir -p "$t/home" "$t/data" "$t/tmp"
: > "$t/fixture.env"
env -i PATH="$PATH" LANG=C.UTF-8 HOME="$t/home" TMPDIR="$t/tmp" \
  MEMPHIS_HOME="$t/data" MEMPHIS_DATA_DIR="$t/data" \
  MEMPHIS_ENV_FILE="$t/fixture.env" DATABASE_URL="file:$t/runtime.sqlite" \
  NODE_ENV=test node_modules/.bin/vitest run --reporter=dot --maxWorkers=1 <files>
```

- New hardening suite — `tests/integration/backup-recovery-hardening.test.ts --reporter=verbose`:
  **10/10 passed** in one file (final run after lint fixes, 55.89 s). Covers authenticated
  CLI evidence + `clean --keep 0` protection, forged newer unauthenticated/invalid-MAC
  evidence not displacing the trusted archive, re-check immediately before removal,
  full-chain digest change detection, fail-closed linked/unreadable watermark, rejection of
  an archive with a rewritten older block and stale watermark, symlink/FIFO/oversized
  archive rejection, linked/oversized paired credential archive rejection, lock exclusivity
  and recovery, and drill audit suppression vs explicit verification audit emission.
- S4 regression selection, 31 files in four sequential batches:
  `tests/backup.test.ts`, `tests/integration/backup-{content-drill,list-verify,restore-drill,s4,soul-policy}.test.ts`,
  `tests/integration/{credential-package,scheduler-backup,vault-setup-restore-guard}.test.ts`,
  `tests/regression/backup-routing-and-help.test.ts`,
  `tests/unit/backup-{env-redacted,exclude-policy-contract,isolated-restore-safety,pepper-restore-path,pepper-restore-validation,publish-atomic,restore-cross-device,retention-s4,runtime-database-restore,runtime-database}.test.ts`,
  `tests/unit/{cli-registry-consistency,cli.backup,cli.help,db-snapshot-contract,restore-entrypoint-safety,rollback-manager,scheduled-backup,scheduler-backup-occurrence,scheduler-runtime-status,scheduler-v2-hardening,scheduler-worker-dispatch}.test.ts`:
  - batch 1 (6 files): **52/52 passed** after the retained `tests/backup.test.ts` expectation
    was aligned (initial 51/52 failure was that stale expectation; the corrected file passed
    4/4 alone).
  - batch 2 (8 files): **55/56** in the combined run; the single failure was a 30 s timeout
    of `backup-isolated-restore-safety.test.ts > CLI help advertises…` under concurrent host
    load (2 CPUs, other sessions building/testing). Re-run of that test alone: **1/1 passed**
    (26.61 s) → 56/56 across the 8 files.
  - batch 3 (8 files): **43/43 passed**.
  - batch 4 (9 files): **57/58** in the combined run; the single failure was a 30 s timeout of
    `cli.help.test.ts` under the same host load. Re-run alone: **1/1 passed** (19.62 s) →
    58/58 across the 9 files.
  - Total selection result: **209/209 tests passed across 31 files** (two host-load timeouts
    each passed in an isolated rerun; no assertion failure remained).
- `node_modules/.bin/tsc -p tsconfig.json --noEmit`: exit 0, no diagnostics.
- Scoped `eslint --no-cache` on all changed source/test files: exit 0, zero errors; two
  pre-existing `process.env` warnings in `backup.ts`.
- `git diff --check`: exit 0.
- No service command, deployment, commit, push, database migration or restore into live paths
  was run; `memphis.service`/dist/TUI/real archives were not touched.

## Remaining blockers / limits (not claimed solved)

- **No live/in-place recovery or production cutover.** The in-place restore refusal and the
  deploy/scheduler rollback hold remain in force; a runtime-wide exclusive maintenance
  boundary, durable replacement journal/generation-pointer commit, startup reconciliation
  and hardware power-loss matrix are still required before live restore/cutover.
- **Standard archive authenticity is evidence-bound, not independent provenance.** The MAC
  is keyed by the external vault pepper and authenticates the verification record plus
  archive digest; it is not a third-party signature, pinned recovery-set identity or
  freshness/anti-replay policy. A whole older genuinely authenticated set can still be
  replayed if the operator accepts it. Legacy unauthenticated evidence in a no-pepper
  environment (standalone runner default) remains integrity-only and documented as such.
- **OS-level egress isolation** during the drill is still the in-process scoped API guard,
  not an OS sandbox; fixture-host OS-level egress denial remains unverified.
- **Cross-store semantic consistency**: the watermark covers all chain block contents and
  measurement is fail-closed, but there is no global snapshot epoch proving case/embedding
  references against source records atomically; some directory enumeration (`sourceManifest`
  walk) remains unbounded by entry count and parent directories are not descriptor-pinned.
- **Independent review** of this incremental hardening (and of the earlier S4 P0/P1 fixes) is
  still required; this document is implementer evidence, not release approval. No commit or
  push was made; stop at this reviewed checkpoint for integration.

## Round 2 — review blockers addressed (2026-12-24, Mavis)

Owner: Mavis. Scope: S4 recovery hardening only in `~/memphis` plus one new integration test
file requested by Ogar in `~/ogar-pipeline.RaEX23/mcode/source`. No real data, real archives,
credentials, DB, production/service/restart/deploy/commit/push, and no edits to
Astra2/Flash/E14/E15/cutover files.

Changes addressing `S4-REVIEW-NEXT.md`:

1. `scripts/recovery-lock.mjs` (+`.d.mts`): single regular owner-only lock file created with
   `O_CREAT|O_EXCL|O_NOFOLLOW` in a validated canonical private root (owner UID, no
   group/other write, no symlink/alias); **no automatic stale reclaim** (existing lock fails
   closed with explicit manual offline recovery required); release verifies same inode and
   bounded owner token before `unlink`, never recursive.
2. `scripts/recovery-retention.mjs`: authenticated class membership is established only after
   the associated archive is present and its rehash matches the record digest; corrupt/missing
   authenticated candidates are protected as `checksum-mismatch` and never suppress an older
   known-good legacy fallback; no-pepper behavior never treats unauthenticated evidence as
   authenticated.
3. Sidecar publication/read/deletion lock coverage: `drillBackup(..., {recordVerification})`
   takes the backup-directory lock around evidence writes (unless caller already holds it);
   `createBackup` passes `lockHeld:true`. Failed drill writes separate
   `.verification-failure.json` and never overwrites preserved good `.verification.json`;
   cleanup removes both. Standalone runner cleanup re-checks protection before each unlink,
   removes failure sidecars, and reports actual deletions only.
4. `scripts/recovery-auth.mjs` (+`.d.mts`), `sidecars.ts`: records are normalized once before
   signing/writing (recursively omit `undefined` properties) and canonical JSON also skips
   them, so MAC matches persisted JSON for optional properties and standalone round-trip.
5. CLI `createBackup` fsyncs archive bytes and checksum sidecar before publication rename;
   post-publication directory fsync failure returns explicit `publicationUncertain: true` and
   keeps the complete archive (no deletion/false failure). Runner fsyncs archive bytes and
   reports `{ok:false, published:true, publicationState:'present-uncertain'}` with preserved
   archive when post-rename sync fails.
6. Backward archive compatibility: watermark has explicit `version: 2` with required
   `blocksDigest`; historical v1/v2-soul manifests without the discriminator are verified
   read-only against legacy fields and report `watermarkCoverage: 'legacy-head-only'` (never
   rewritten); modern `version: 2` without `blocksDigest` is refused.

Actual commands/results in `~/memphis` (fresh isolated `env -i` fixture per command, private
HOME/DATA/TMP/DB, one worker):

```sh
env -i PATH="$PATH" LANG=C.UTF-8 HOME="$t/home" TMPDIR="$t/tmp" MEMPHIS_HOME="$t/data" \
  MEMPHIS_DATA_DIR="$t/data" MEMPHIS_ENV_FILE="$t/fixture.env" \
  DATABASE_URL="file:$t/runtime.sqlite" NODE_ENV=test \
  node_modules/.bin/vitest run --reporter=verbose --maxWorkers=1 \
  tests/integration/backup-recovery-review-regressions.test.ts
# 1 file passed, 8/8 tests; includes lock stale/replaced/symlink, corrupt auth vs older
# legacy keep 0, MAC undefined normalization, separate failure evidence, historical
# manifest compatibility + modern missing digest refusal, CLI and runner post-publication
# fsync-uncertain preservation.
```

```sh
# combined run before adding the two fsync cases (same command shape):
# backup-recovery-hardening.test.ts, backup-recovery-review-regressions.test.ts,
# backup-retention-s4.test.ts, backup-publish-atomic.test.ts -> 4 files, 29/29 passed.
# hardening suite itself: 10/10 passed (earlier same day).
```

```sh
# broader S4 regression after all review changes:
# tests/backup.test.ts, tests/integration/backup-{s4,soul-policy,list-verify}.test.ts,
# tests/unit/{backup-publish-atomic,backup-retention-s4,db-snapshot-contract,cli.backup,
# scheduled-backup,scheduler-backup-occurrence}.test.ts -> 10 files, 103/103 passed (84.15 s).
```

- `node_modules/.bin/tsc -p tsconfig.json --noEmit`: exit 0 after review changes.
- Scoped `eslint --no-cache` on changed files: exit 0, zero errors; two pre-existing
  `process.env` warnings in `backup.ts`.
- `git diff --check`: exit 0.

### Ogar-requested slice test

Created only `/home/memphis/ogar-pipeline.RaEX23/mcode/source/tests/integration/backup-runner-publication.test.ts`
(2 Vitest tests, English, real runner process on fresh tmpdir fixtures with
`writeBackupChain`, explicit `--data-dir`, clean child env, 60 s child timeout, cleanup):
(1) post-rename directory sync failure → exit 1, real `present-uncertain` JSON, preserved
archive matching checksum, `.publication-pending` present, no `.verification.json`, older
copy preserved under `--keep 1`; (2) successful `--keep 1` publication → only unprotected
same-class archive deleted, older `.publication-pending` copy and other class preserved,
`cleanupDeleted` equals actual removed `.tar.gz` files. Per instruction, **no tests/builds
were run in that slice**; Ogar runs them. No other slice files were modified.

Remaining: production cutover/in-place restore and the whole-system live recovery gates stay
withheld; independent review/integration remains with Ogar; no commit or push.
