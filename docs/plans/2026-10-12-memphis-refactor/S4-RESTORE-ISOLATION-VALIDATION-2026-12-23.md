# S4 restore safety — isolated recovery only (2026-12-23)

**Disposition: interim P0 mitigation verified, in-place recovery remains HOLD.** This supersedes previous statements that per-file swaps, a pre-restore backup, and ordinary exception rollback make live restore atomic. It addresses the independently reviewed live-writer/crash and dotenv rollback defect by removing all destructive restore operations, not pretending to have implemented a transactional live replacement.

No production data, real archives, vault, actual credentials, account, model, provider or service was used for these tests. No deployment, push or commit. The fresh-install destructive script was never invoked; its stop is verified statically. Quarterly shell execution was a synthetic mock with a private fake CLI, not a live drill.

## Contract and safety design

- CLI: `memphis backup restore <file> --into <fresh-directory> [--yes]`. Operator authentication/confirmation still required on the CLI. Implicit restore, legacy programmatic `memphisRoot` destination and `--pepper-restore` now explicitly refuse even if no target currently exists. The standard archive cannot recover credentials or install a pepper.
- The fresh target must not exist (even empty, symlink or dangling symlink); parent must be an existing real directory, owned by the operator and not group/world writable. Reject overlapping configured active data roots (including their resolved aliases), runtime DB, dotenv and explicitly configured vault filenames. Parent ancestry through symlink is refused. This is a private-directory, normal local-user safety boundary; it is not protection against arbitrary code execution by the same UID, mount changes by a trusted administrator, or an adversary with full host access.
- Source/verification: choose the archive from explicit pathname or backup directory, check checksum/format and validate contents in a private same-parent stage; no source/archive/backup-root writes. Every placement from the archive stays below the staged data root; collisions fail closed. Runtime DB uses the recovered relative `runtime/<basename>` placement, never installation `DATABASE_URL`. Existing legacy v1 data-directory placement still works; a duplicate raw/staged destination is refused.
- Sync complete staged files/directories, revalidate fresh target, then reserve the container by exclusive `mkdir(0700)`. Publish only one complete directory by same-filesystem rename into `<container>/data`; sync the target and parent afterwards. If a competing target appears, refuse without deleting it. If the publication becomes durability-uncertain after rename, preserve the resulting generation and report failure, not success. A kill before publication may leave an empty reservation and/or private partial stage, while kill after publication leaves a complete recovered generation; no original live data is swapped. Retry against **a different new target**; never auto-delete ambiguous prior output.
- The return includes `restoredPath` and `runtimeDatabasePath` (nullable if absent), `isolated:true` and `preRestoreBackup:null` because no live data is modified. `.env-redacted` stays inert; no merge into installation dotenv, no live operator import, no vault writes, no external database replacement, no runtime start and no pre-restore snapshot or log mutation. A reported success is isolated data extraction, **not** a working production installation.
- Source: `src/infra/cli/commands/backup.ts:1127–1265,1444–1465` (restore helpers and handler), plus corrected CLI usage/help in `src/infra/cli/handlers/system.handler.ts` and `src/infra/operator-guide.ts`. Removed prior per-item rename/rollback, external DB install, dotenv merge and pepper application code.

## Compatibility and entrypoint safety

This is intentionally breaking for legacy destructive restore. `src/backup/rollback.ts:106–145` now catches the explicit in-place rejection and reports unsuccessful rollback; the snapshot remains and all current data remains unchanged. Do **not** describe RollbackManager/in-place rollback as working. The old source calling `restoreBackup({memphisRoot: ...})` cannot accidentally report success because `into` is mandatory.

`scripts/fresh-install/06-fresh-install-and-restore.sh:1–11` now unconditionally prints a safety warning and exits status 78 before any old work, including the formerly destructive tear-down; historical implementation remains unreachable for audit. The old flow would remove the installation before invoking the now-refused restore, and a standard archive cannot reconstruct omitted vault state. Its README and the production recovery runbook now prominently prohibit using that flow; no automatic cutover commands are provided. `scripts/quarterly-restore-drill.sh` uses an explicitly fresh recovery container and checks the actual isolated output path and marker. It exercises independent archive content drill rather than rebuilding an index against installation settings. It does not claim complete credential recovery or deployment. `docs/runbooks/QUARTERLY_RESTORE_DRILL.md` explains limits. The legacy script was not invoked even in a fixture.

## Verified test evidence

Final shared archive sources were stable except the other agent's separate additional exclusion variant hardening (independently validated). Escalation for local tests was necessary because the restricted execution sandbox returned EPERM from tar/child-process execution. The only approved reason was isolated, synthetic test subprocess execution, without real services/credentials. Final command:

```sh
MEMPHIS_TEST_ALLOW_AUDIT_WRITE=0 ./node_modules/.bin/vitest run \
  tests/backup.test.ts tests/integration/backup-restore-drill.test.ts \
  tests/integration/backup-s4.test.ts tests/integration/vault-setup-restore-guard.test.ts \
  tests/unit/backup-pepper-restore-validation.test.ts tests/unit/backup-pepper-restore-path.test.ts \
  tests/unit/backup-env-redacted.test.ts tests/unit/db-snapshot-contract.test.ts \
  tests/unit/backup-runtime-database-restore.test.ts tests/unit/backup-restore-cross-device.test.ts \
  tests/unit/backup-isolated-restore-safety.test.ts tests/unit/rollback-manager.test.ts --reporter=dot
```

**73/73 PASS in 12 files (69.13 s).** Existing tests have been adjusted only for intentionally removed destructive behavior; actual DB contents, WAL snapshot row checks, archive path/hash validation, no secrets, immutable live files and backup retention assertions remain. Legacy invalid chain/plaintext fake DB in RollbackManager fixture was corrected to valid synthetic chain and SQLite so it exercises real refusal rather than failing before reaching rollback.

New `tests/unit/backup-isolated-restore-safety.test.ts` includes:

1. Active SQLite WAL writer and new committed rows after backup; isolated copy contains the earlier snapshot, writer/runtime DB remains intact, live dotenv and marker unchanged, no extra archive/log; output placement verified.
2. Refusal of missing explicit destination, legacy live destination, existing empty/linked destination, symlink parent, writable parent, nested active data root and pepper option.
3. Invalid checksum before target creation.
   4–5. Actual fixture child SIGKILL before and after the single publication rename, original state checked, correct complete or absent isolated tree, ambiguous target protected, retry in new target succeeds.
4. Simulated competing target after revalidation, before reservation; competitor file preserved.
5. Injected directory fsync error after publication, failure reported while preserving complete isolated output and live data.
6. Actual JSON CLI help (including operator guide) no longer advertises old in-place/pepper behavior and says legacy rollback disabled.
7. Refusal of absent but reserved configured DB, dotenv and explicit vault filepath.

```sh
bash -n scripts/fresh-install/06-fresh-install-and-restore.sh
bash -n scripts/quarterly-restore-drill.sh
MEMPHIS_TEST_ALLOW_AUDIT_WRITE=0 ./node_modules/.bin/vitest run tests/unit/restore-entrypoint-safety.test.ts --reporter=dot
```

**3/3 PASS** (1.70 s). Static first executable statements are literal warning followed by unconditional exit 78, preceding any old work; quarterly command uses fresh `--into` and no install-root override/rebuild/pepper flag. A synthetic quarterly shell fixture with a temporary fake `node` executable intercepted all create/verify/restore/drill calls, supplied a fixture archive marker, enforced nonexisting destination, returned isolated data path, checked expected calls and successful cleanup/unchanged fixture source. No real CLI or production script invocation occurred; syntax-only check for the dangerous fresh-install script.

Earlier partial run under restricted sandbox: 53/63 passed, 10 subprocess/EPERM failures; final unrestricted synthetic run resolved those. Intermediate stale help assertion revealed operator-guide duplication and was fixed; final 73/73 includes both help surfaces. Final `./node_modules/.bin/tsc -p tsconfig.json --noEmit` passed (exit 0). Git whitespace check clean.

## Remaining release gate

The solution is deliberately isolation-only; **V08/V09 cannot be marked complete for production recovery** solely on this evidence. In-place restore requires a separately reviewed runtime-wide maintenance lock shared across Rust/TS writers/scheduler/startup, durable restore journal or generation-pointer commit across all data, fsync/rollback and restart reconciliation at each boundary, exact authenticated credential/vault/identity/config linkage, independent trust anchor and archive/retention provenance, cross-store epoch/semantic completeness, and fixture-host OS-level isolated acceptance. Power loss on actual hardware and production startup/cutover are untested. The script safety stop must remain until that work passes acceptance; never use an isolated output as authority to erase the original. Existing untrusted legacy archives are not promoted to authenticated recovery sets by this change.
