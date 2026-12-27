# S4 isolated recovery — reserved path aliases and trusted ancestry (2026-12-23)

**Disposition: scoped follow-up to the independent cross-review, not approval of in-place restore or production cutover.** Prior isolated restore refused existing targets and compared some reserved paths lexically, which let a missing configured runtime/credential filename reached through a symlink alias be accidentally created as a recovery directory. A privately owned immediate parent could also be vulnerable if a group/world-writable non-sticky ancestor permitted replacement. No actual user path, backup, credential, service or production state was inspected or modified; all tests use isolated synthetic fixtures, no provider or network. No deploy/push/commit.

## Implementation and boundary

`src/infra/cli/commands/backup.ts:1150–1240`:

- `potentialCanonicalPath` walks from the resolved configured location to the nearest existing ancestor, using realpath to canonicalize it and appending the unresolved suffix. Missing suffix is allowed; dangling alias, inaccessible path, non-directory ancestor, ELOOP or other resolution ambiguity fail closed. An existing alias is never mistaken for a missing node. Compare both lexical and potential canonical reserved paths with the actual explicit fresh target, in both ancestor/descendant directions.
- Apply the comparison to the active data root, configured local runtime DB, installation dotenv and both vault-state/entries paths. Credential paths come from the authoritative `resolveVaultPath`, including trimmed relative overrides, installation-root discovery and legacy fallback; no reconstruction from cwd alone. At no point read a vault/config file's content for the guard.
- Require the immediate parent to be a real canonical owner-controlled directory with no group/other write bit. Walk every ancestor using lstat; each must be a directory owned by the executing UID or root; reject group/other-writable ancestry unless sticky. A trusted sticky ancestor such as system /tmp remains usable because every child on the path is also a trusted-owner directory. Existing freshness checks and final revalidation before exclusive reservation remain.
- This is a conservative ordinary Unix filesystem boundary, not a fully descriptor-anchored transaction. Root/administrator, same UID, hostile mount changes and path/ACL race beyond these owner/mode assumptions are not claimed solved. In-place restore and legacy rollback remain explicitly refused; new recovery into fresh container/data only.

## Synthetic evidence

Focused command from checkout, run with execution approval solely for test subprocesses/tar (restricted mode had denied child process creation in prior tests):

```sh
MEMPHIS_TEST_ALLOW_AUDIT_WRITE=0 ./node_modules/.bin/vitest run tests/unit/backup-isolated-restore-safety.test.ts --reporter=dot
```

**16/16 PASS (15.97 s).** Nine existing isolation tests remained green. New cases cover:

- Missing active data root, runtime SQLite, dotenv, vault entries and ancestor of missing vault-state file, all configured through a symlink alias; canonical target refusal before archive access, and real successful isolated restore to an independent sibling with active synthetic WAL writer unchanged.
- Relative vault path with leading/trailing whitespace resolved from a discovered fixture installation root when child process runs from nested working directory (no runtime-root override); refusal before archive read.
- Dangling active-root, DB, dotenv and vault symlink aliases rejected, without creating any recovery target or dangling alias target.
- Mode-0777 non-sticky ancestor enclosing private immediate parent refused; same fixture switched to trusted sticky mode 01777 accepts a fresh complete isolated generation, original source marker unchanged.

Combined regression gate after the change:

```sh
MEMPHIS_TEST_ALLOW_AUDIT_WRITE=0 ./node_modules/.bin/vitest run \
  tests/backup.test.ts tests/integration/backup-restore-drill.test.ts \
  tests/integration/backup-s4.test.ts tests/integration/vault-setup-restore-guard.test.ts \
  tests/unit/backup-pepper-restore-validation.test.ts tests/unit/backup-pepper-restore-path.test.ts \
  tests/unit/backup-env-redacted.test.ts tests/unit/db-snapshot-contract.test.ts \
  tests/unit/backup-runtime-database-restore.test.ts tests/unit/backup-restore-cross-device.test.ts \
  tests/unit/backup-isolated-restore-safety.test.ts tests/unit/rollback-manager.test.ts \
  tests/unit/restore-entrypoint-safety.test.ts --reporter=dot
```

**83/83 PASS in 13 files (66.35 s).** Includes actual synthetic child SIGKILL before/after sole publication rename, post-publication sync error, competing reservation, active WAL reader/writer, legacy in-place refusal and static/mock-only script safety tests. The historical destructive script was not invoked. Final `./node_modules/.bin/tsc -p tsconfig.json --noEmit` passed (exit 0). Whitespace diff check clean.

The earlier 200/200 integrated P0 gate and compiled CLI smoke predated this follow-up; this narrower regression gate is independent evidence, not a claim that the entire integrated suite ran after this patch. Existing backup authenticity and full crash-recoverable production cutover constraints remain open.

## Follow-up — default SQLite and transient companion paths

The schema (`src/infra/config/schema.ts:138`) declares `DATABASE_URL=file:./data/memphis.db` when absent; the existing public `resolveRuntimeDatabasePath()` deliberately returns null when no input is provided. `reservedRuntimeSqlitePaths()` in `src/infra/cli/commands/backup.ts:1216–1241` obtains the default from the authoritative schema without loading other configuration, preserves the public helper contract, and protects relative SQLite paths in both the current process cwd and authoritative discovered install root (user service `WorkingDirectory` is that root). It reserves DB base and `-wal`, `-shm`, `-journal` filenames for both lexical and potential canonical base paths, including missing DBs, symlink directory aliases and existing DB filename symlinks. The existing alias-resolving conflict check also canonicalizes individual companion paths. This guard only excludes recovery targets; it opens no DB and never creates, checkpoints, copies or deletes active SQLite companions.

Final focused evidence after this additional patch:

```sh
MEMPHIS_TEST_ALLOW_AUDIT_WRITE=0 ./node_modules/.bin/vitest run tests/unit/backup-isolated-restore-safety.test.ts tests/unit/backup-runtime-database-restore.test.ts --reporter=dot
```

**23/23 PASS in 2 files (31.87 s).** Includes all 16 prior safety fixtures and 5 runtime DB placement/public-helper tests plus two new tests: (1) nonexistent aliased DB sidecar names and canonical/alias companion names for an existing synthetic DB filename symlink, without reading/opening fixture DB contents as part of guard; each missing target refused, file marker preserved. (2) child with an independently discovered temporary install root, nested cwd, no DATABASE_URL initially, then explicit relative DATABASE_URL; checks 16 combinations of default/configured relative × current cwd/install root × base/WAL/SHM/journal all refuse before archive open or target creation, public helper still returns null on absence. The 83/83 combined gate above preceded this last bounded guard extension; this final focused rerun is accurately delimited. No runtime, real state or deployment.

Final follow-up `./node_modules/.bin/tsc -p tsconfig.json --noEmit` passed (exit 0); whitespace diff check clean.
