# Deployment and scheduler rollback safety hold — 2026-12-23

This is a scoped response to the caller-side incompatibility in the isolated restore cross-review. The previous fallback data rollback intentionally refuses live cutover, but the deploy caller could restart the service after a false rollback result, and the scheduler could change source via git pull before the deployment preflight. This patch is a safety hold, **not an implementation of transactional deployment/rollback**.

## Behavior

- Added `src/infra/deploy/deployment-safety.ts` pure preflight shared by the deploy dispatcher and scheduler. All real mutating `run` and `rollback` actions are refused without an explicit trusted programmatic transactional adapter. This requires `rollbackCapability: 'transactional'` plus callable snapshot capture/rollback for run or snapshot listing/rollback for explicit rollback. The default CLI, MCP/gateway and scheduler do not supply this adapter. No environment variable or CLI setting can lift the hold. Synthetic dependency fixtures supply explicit callbacks; this is not evidence that a production transactional adapter exists.
- Applies to local-service, custom **and build-only**. The build-only name is not an isolation guarantee: the existing path invokes arbitrary shell test/build commands in the selected runtime checkout and can overwrite deployed artifacts. Previously all profiles created recovery snapshots and attempted rollback. Do not retain that misleading safety path. Separately isolated manual development builds/tests remain available, e.g. a private temporary clone/output dir and `tsc --outDir <private-dir>/dist` rather than the live deployment command. Never claim that building in the installed runtime is safe because it omits a service restart.
- Preflight refusal precedes snapshots, test/build/deploy commands, service status/restart and network health probes. The scheduled `git-pull-build` branch applies it before project root inspection, any git pull, log-to-file call in that branch or the deploy pipeline. Normal scheduler task outcome/audit recording can still report the refused action. The existing historical git-pull/build body has no reachable default mutating path under the hold.
- Read-only planning for `--dry-run` works across run, health, rollback. It returns a plan, no service status, no snapshot listing/capture, no rollback, no commands and no health probe; it explicitly includes an executionBlockedReason for a held mutating action. Dry-run rollback reports requested index, not a fictional inspected snapshot. Planning resolves HOST/PORT fields only, without invoking full secret-resolving config load. Human CLI output marks dry-run as no execution. An actual explicit health action remains available as diagnostics and may query/check the configured service/URL; dry-run health does not.
- In the future trusted adapter/synthetic flow, an empty/unconfirmed snapshot and a custom profile without deploy command refuse before commands. Automatic rollback and explicit rollback only restart after receiving literal success:true **and the requested snapshot ID**. False/throw/mismatched IDs fail closed with fixed safe diagnostic; no rollback-triggered service inspection, restart or health probe. If the deploy step already triggered a restart, a failed post-health rollback never triggers a second one or claims the initial restart did not occur. A confirmed rollback followed by a failed service restart reports those two facts distinctly.
- CLI usage, scheduler help, gateway tool help/description and exact generated tool manifest entry now describe the hold. Permissions, tool tiers/schema and unrelated scheduler changes are unchanged.

## Verified evidence

Final focused **34/34 tests passed**, 4 files, 14.03 s: 22 deployment pipeline fixture tests, 3 CLI handler/projection tests, 1 scheduled command guard test, 8 tool-manifest contract tests. All mutating-effect callbacks are synthetic Vitest spies: not real systemctl, git, shell, snapshot, network or service. Cases include all default profile holds, incomplete capability, empty snapshot ID, direct environment bypass refusal, all dry-run actions, no restart on false/throw/wrong snapshot in both rollback paths, initial restart but no second restart after post-deploy health failure, matching successful explicit/automatic synthetic rollback, failed restart distinction, authorized isolated synthetic build-only, scheduler zero spawn before refusal, accurate human/JSON CLI and manifest round-trip. Earlier 24/24 and 33/33 were subsets/earlier repetitions, not additional unique test counts.

Exact final fixture command from checkout:

```sh
D=$(mktemp -d /tmp/ogar-s4-deploy-gate-posthealth.XXXXXX)
mkdir -p "$D/home" "$D/memphis" "$D/tmp"
: > "$D/fixture.env"
env -i PATH="$PATH" LANG=C.UTF-8 HOME="$D/home" MEMPHIS_HOME="$D/memphis" \
 MEMPHIS_DATA_DIR="$D/memphis" MEMPHIS_RUNTIME_ROOT="$D" MEMPHIS_ENV_FILE="$D/fixture.env" \
 TMPDIR="$D/tmp" DATABASE_URL="file:$D/runtime.sqlite" NODE_ENV=test \
 node_modules/.bin/vitest run tests/unit/deploy-pipeline.test.ts tests/unit/deploy.command.test.ts \
 tests/unit/scheduler-deploy-command.test.ts tests/unit/tool-manifest.test.ts \
 --reporter=verbose --maxWorkers=1

node_modules/.bin/tsc -p tsconfig.json --noEmit
git diff --check
```

All test state and captured logs were temporary and private (final test log `/tmp/ogar-s4-deploy-tests-final2.log`). Scoped and whole tracked diff whitespace checks passed; new safety guard checked separately. No production service status, service restart, network, git pull, archive, actual credentials, snapshot, source checkout update, install or deployment performed. Source changes are local and uncommitted. No claim is made that ordinary application startup or an explicitly requested health diagnostic does not perform its existing service/configuration reads.

## Remaining release boundary

Live deployment/cutover/restore remain held until a reviewed transactional adapter provides runtime writer exclusion and durable crash recovery with independently validated snapshot/set identity, including failure/restart tests. A fixture capability declaration is not that adapter. Generic manual shell commands and direct service-admin commands outside the deploy/scheduler flow remain separate authorized operations, not automatically covered by this hold. Standard archive authenticity, retention evidence and publication durability are separate S4 issues.
