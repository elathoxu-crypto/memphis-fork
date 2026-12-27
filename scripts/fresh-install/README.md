# Fresh-install + restore audit — disabled

> **SAFETY HOLD — do not run the historical tear-down workflow.** The script exits unconditionally (status 78) before any backup, installation change, or deletion.

The historical script would delete the active data and installation, reinstall Memphis and invoke a standard archive restore. That flow is no longer supported: standard archives deliberately omit protected vault material, and possessing the old pepper cannot recreate omitted entries. Moreover, live in-place restore and legacy rollback are disabled while writer exclusion and crash-recoverable cutover are being implemented.

Preserve the original installation, credentials, identity, all recovery material and backups. For ordinary data, the supported recovery command is:

    memphis backup restore <file> --into <fresh-directory>

The target must be new, outside the active data tree, in an existing owner-controlled parent. It produces an isolated data generation without modifying installation dotenv, the active DB or vault, or starting Memphis. See the [recovery runbook](../../docs/runbooks/RESTORE-FROM-BACKUP.md).

The legacy source is retained below an unconditional safety guard only for engineering audit. Do not bypass that guard, do not treat an isolated archive export as a production cutover, and do not assume an old success report certifies the current workflow. Fresh install and migration require a separate reviewed transactional cutover, authenticated recovery set, independent fixture-host acceptance, and verification of the preserved original generation.
