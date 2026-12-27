# S4 validation checkpoint — 2026-12-23 (Ogar)

**Baseline:** dirty `feat/native-brave-search`, HEAD `7a5f7512b7391e5f07351da79bd16656b55df604`, existing S4 implementation from prior DeepSeek/Codex sessions retained. Followed `CONTINUATION-2026-12-23.md`; no commit, push or live deployment. This is local fixture evidence, not operator/live acceptance or independent release approval. No real vault files, provider credentials, production runtime, existing backups or external services were accessed by these tests.

## Verified baseline and subprocess limitation

```sh
node_modules/.bin/tsc -p tsconfig.json --noEmit
# exit 0; no TypeScript diagnostics
```

The previous scheduler TS2554 is absent. Initial selected tests used a private HOME, MEMPHIS_HOME, MEMPHIS_DATA_DIR, SQLite DB, env-file path and TMPDIR; Vitest's own setup also generates a fresh isolated fixture per test file.

```sh
t=$(mktemp -d /tmp/ogar-s4-validation-XXXXXX)
mkdir -p "$t/home" "$t/memphis" "$t/tmp"
env HOME="$t/home" MEMPHIS_HOME="$t/memphis" MEMPHIS_DATA_DIR="$t/memphis" \
  TMPDIR="$t/tmp" DATABASE_URL="file:$t/runtime.sqlite" MEMPHIS_ENV_FILE="$t/fixture.env" \
  MEMPHIS_TIER3_PERSIST=0 MEMPHIS_BASAL_PROMPT_ENABLED=0 \
  node_modules/.bin/vitest run \
  tests/integration/backup-s4.test.ts tests/integration/backup-list-verify.test.ts \
  tests/integration/backup-restore-drill.test.ts tests/integration/credential-package.test.ts \
  tests/integration/scheduler-backup.test.ts tests/unit/backup-retention-s4.test.ts \
  tests/unit/scheduler-backup-occurrence.test.ts tests/unit/scheduled-backup.test.ts \
  tests/unit/backup-publish-atomic.test.ts tests/unit/backup-runtime-database-restore.test.ts \
  tests/unit/db-snapshot-contract.test.ts tests/unit/scheduler-v2-hardening.test.ts \
  --reporter=dot --maxWorkers=1
# 8 files passed, 4 failed; 95/105 tests passed; 10 subprocess-related failures
```

The ten failures were confined to spawnSync/execFileSync tar and Node child invocations (EPERM or missing child stdout). A minimal sandbox reproduction showed EPERM from `spawnSync('tar',['--version'])` and `spawnSync(process.execPath,['-e','console.log(42)'])` despite a child status of 0; the latter's stdout was empty. These results are not evidence of broken recovery code.

The four affected suites were repeated after approval for local subprocesses, with a cleared environment, private fixture paths and Vitest per-file isolation:

```sh
t=$(mktemp -d /tmp/ogar-s4-subprocess-XXXXXX)
mkdir -p "$t/home" "$t/memphis" "$t/tmp"
env -i PATH="$PATH" LANG=C.UTF-8 HOME="$t/home" MEMPHIS_HOME="$t/memphis" \
  MEMPHIS_DATA_DIR="$t/memphis" TMPDIR="$t/tmp" DATABASE_URL="file:$t/runtime.sqlite" \
  NODE_ENV=test node_modules/.bin/vitest run \
  tests/integration/backup-s4.test.ts tests/unit/backup-publish-atomic.test.ts \
  tests/unit/backup-runtime-database-restore.test.ts tests/unit/db-snapshot-contract.test.ts \
  --reporter=verbose --maxWorkers=1
# exit 0; 4 files, 49/49 tests passed
```

Thus **all 105 selected tests across the 12 suites have a passing result**, comprising 56 passing cases from the eight initially-green suites and 49 in the subprocess-enabled repetition. No product code was changed to obtain this result; all 10 prior execution-environment failures passed with real tar/Node subprocess support.

Coverage evidenced in these suites:

- Standard backup includes committed WAL rows, multiple SQLite files with matching basenames, and case and embedding index data; sensitive credential/grant variants are omitted.
- Archive checks reject traversal, absolute paths, duplicate names, links, noncanonical placement, tampered bytes/manifests/watermarks/identity and corrupted hashes. Restore rolls back filesystem and outer database fixture changes after injected log-write failure.
- Credential-package tests cover independent synthetic encrypted v2 entries, DID/seed matching, separate protected material, faulty key/ciphertext, role substitution, restrictive permissions, linked targets, partial export/restore faults, and safe error output. These do not imply that actual operator credentials have been validated.
- Built-in scheduling tests cover occurrence claims, replay, one scheduling authority, failure and stale evidence, restart, unknown state handling, concurrent/expired lease and durable-claim failure.
- Retention tests preserve paired and last verified recovery sets and operator copies. Real standalone runner tested with valid and invalid fixture sources.
- Scope-based network guard blocks test API calls in drill context. This demonstrates test-covered local APIs, not an operating-system-level egress-isolation guarantee.

## Additional validation in progress

Private compiled CLI fixture and nearby regression suites are tracked below as they finish; shared `dist/`, runtime data and services remain untouched.

### Neighboring legacy and scheduler regressions

```sh
t=$(mktemp -d /tmp/ogar-s4-regressions-XXXXXX)
mkdir -p "$t/home" "$t/memphis" "$t/tmp"
env -i PATH="$PATH" LANG=C.UTF-8 HOME="$t/home" MEMPHIS_HOME="$t/memphis" \
  MEMPHIS_DATA_DIR="$t/memphis" TMPDIR="$t/tmp" DATABASE_URL="file:$t/runtime.sqlite" \
  NODE_ENV=test node_modules/.bin/vitest run \
  tests/integration/backup-content-drill.test.ts tests/unit/backup-env-redacted.test.ts \
  tests/unit/backup-exclude-policy-contract.test.ts tests/unit/backup-pepper-restore-path.test.ts \
  tests/unit/backup-pepper-restore-validation.test.ts tests/unit/backup-restore-cross-device.test.ts \
  tests/unit/backup-runtime-database.test.ts tests/unit/cli.backup.test.ts \
  tests/regression/backup-routing-and-help.test.ts tests/unit/scheduler-runtime-status.test.ts \
  tests/unit/scheduler-worker-dispatch.test.ts --reporter=verbose --maxWorkers=1
# exit 0; 11 files, 34/34 passed
```

All previously selected plus neighboring cases now have **139/139 passing results across 23 distinct test files**. The first sandbox-only EPERM failures are excluded from the passing count, having been resolved by the subprocess-enabled repetition of the same four files. The neighboring regression set includes real legacy archive drills, >1 MiB tar listing, corrupt SQLite denial, recognized backup chain directories, dotenv exclusion/redacted restore, pepper validation before mutation, actual cross-device refusal on this host's fixture, CLI routing/help, worker dispatch and scheduler runtime status.

### Private build for compiled CLI acceptance

From the repository, without writing its `dist/` or changing the installed runtime:

```sh
b=$(mktemp -d /tmp/ogar-s4-private-build-XXXXXX)
mkdir -p "$b/home" "$b/tmp"
cp package.json "$b/package.json"
cp -a bin scripts "$b/"
ln -s "$PWD/node_modules" "$b/node_modules"
ln -s "$PWD/crates" "$b/crates"
env HOME="$b/home" TMPDIR="$b/tmp" \
  node_modules/.bin/tsc -p tsconfig.json --outDir "$b/dist"
# exit 0
```

This private build uses the existing local compiled Rust bridge as a read-only dependency; it is not a new Rust build, installation or deployment.

From that private build directory, the compiled entrypoint was then exercised by the existing synthetic CLI fixture:

```sh
cd "$b"
env -i PATH="$PATH" LANG=C.UTF-8 HOME="$b/home" TMPDIR="$b/tmp" \
  MEMPHIS_HOME="$b/home/.memphis" MEMPHIS_DATA_DIR="$b/home/.memphis" \
  DATABASE_URL="file:$b/home/runtime.sqlite" NODE_ENV=test \
  node --import tsx /home/memphis/memphis/tests/integration/backup-recovery-cli.mts
```

Actual exit 0 and output:

```text
create 0
verify 0
export-credentials 1
export-credentials 0
verify-credentials 0
drill 0
list 0
clean 0
restore 1
S4_CLI_OK
```

The two nonzero subcommand results are expected assertions: wrong synthetic operator passphrase fails without publishing a credential package, and the final restore attempt over populated fixture data is refused. The script asserts:

- two SQLite snapshots (external runtime DB and case index), each with committed WAL data;
- encrypted fixture entries exported and verified twice, identity seed matches public DID;
- isolated drill checks one chain block, two databases and one embedding index; credential recovery verified;
- complete recovery-set sidecar; no corrupt entries in listing; dry-run retention protects the verified set, even at keep=0;
- source fixture's vault state, vault entries, DID, operator config and chain block bytes unchanged; opened SQLite source contains its original session row;
- no synthetic private value in CLI stdout/stderr and no network attempt marker from the offline guard.

Standard archive restoration to isolated target directories and rollback fault injection were independently exercised in the passing Vitest integration tests; the compiled CLI fixture did **not** overwrite a populated target.

## Result and next release gate

**Nearest local V08/V09 recovery milestone is green.** Source typecheck, 139 selected/neighboring synthetic test cases, and the separately compiled CLI fixture all passed. All previously present implementation changes are retained. The validation checkpoint is the only file added in this validation pass; no product-code change was necessary to correct the observed sandbox-only failures.

These results do not prove every release invariant. Before deployment/acceptance: independent code review of the S4 change set and broader relevant V01–V07/V11 regression evidence; confirm explicit operator authorization for deployment; measure live scheduling, actual encrypted recovery material and restore behavior through a separately scoped safe acceptance procedure (do not restore over real data). No live service was stopped, restarted, modified or contacted in this validation pass. Do not mark the entire S1–S9 refactor complete from this checkpoint.
