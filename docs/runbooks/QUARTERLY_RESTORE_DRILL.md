# Quarterly Restore Drill

Validates ordinary backup recovery in an isolated fresh data tree. This is not a production cutover or proof that a full credential recovery set is available. Run quarterly so the first time you discover a broken backup is _not_ the day a disk dies.

## What it does

`scripts/quarterly-restore-drill.sh` runs five steps end-to-end:

1. Take a fresh backup tagged `quarterly-drill-<UTC date>`.
2. Verify the backup file passes integrity check.
3. Restore using explicit `--into` into a fresh child of the private temporary directory; require the returned data root and isolation marker.
4. Repeat the independent archive content drill (chains, SQLite and inventory).
5. Check no installation dotenv or vault directory was restored. Do not start a runtime or rebuild indexes against installation settings.

Any step failing exits non-zero with `[FAIL] ...`. Successful runs end with `[PASS] quarterly-restore-drill complete`.

Successful runs clean the temporary recovery container via the EXIT trap. Failure preserves it and the drill log for investigation.

## Manual run

```bash
./scripts/quarterly-restore-drill.sh
```

Optional: `MEMPHIS_DRILL_TAG=adhoc-2026-04-29` to override the backup tag.

## Recommended schedule registration

Run quarterly at 4 AM on the first day of every third month:

```bash
memphis schedule add \
  --type shell \
  --cron "0 4 1 */3 *" \
  --name "quarterly-restore-drill" \
  --value "$(pwd)/scripts/quarterly-restore-drill.sh"
```

Inspect with `memphis schedule list`. On failure the script exits non-zero AND preserves its temp directory + drill log so the operator can inspect them; successful runs clean up entirely.

## What this drill does NOT cover

- It runs the backup restore, but does not actually boot a Memphis daemon against the restored tree (skips fastify listen, channel gateway, scheduler). Boot-time drills live in `scripts/drill-vault-runtime-recovery.sh`.
- It does not exercise protected credential recovery or vault unlock; those require a separate authenticated recovery-set fixture and independently reviewed cutover.
- It does not validate cross-version compatibility (chain blocks written by v1.6 restored on v1.8). That's covered by `tests/integration/chain-format-compat.test.ts` (Track C4).

## When this drill fails

`[FAIL] backup verify rejected ...` — the backup file is corrupt. Check disk health and recent backup logs (`memphis audit search --action backup.create.failed`).

`[FAIL] isolated recovery failed` — keep the log and output; investigate without changing the live runtime. Do not apply a migration or install the recovered tree merely to pass this drill.

`[FAIL] chain verify rejected` — chain integrity is compromised in the restored tree. Open an incident and run `memphis chain verify --json` against the live runtime to compare.
