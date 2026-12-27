# Ogar final current TypeScript regression gate — 2026-12-23

**GREEN: 701/701 selected tests in 81 distinct files, one combined execution.** Whole-project TypeScript typecheck, shell syntax and whitespace checks passed. No source or test was changed by this gate. This is the final selected TS regression gate before separately scoped local model acceptance; not full-repository, live deployment or release approval.

Repository branch `feat/native-brave-search`, base revision `7a5f7512b7391e5f07351da79bd16656b55df604`. Evidence relates to this exact combined dirty worktree after S4 P0 fixes and subsequent canonical/default SQLite path reservations and deploy/scheduler rollback hold changes. All other source agents had completed; they reported no active writers in scope. Source fingerprint unchanged across the gate.

## Deduplicated scope

The literal list below is the sorted union of:

- prior 69-file integrated TS selector in `INTEGRATED-TS-VALIDATION-2026-12-23.md`;
- 31-file S4-only integrated selector in `S4-P0-INTEGRATED-VALIDATION-2026-12-23.md`;
- the follow-up path/SQLite safety and deployment/scheduler/manifest selectors in `S4-RESTORE-PATH-HARDENING-VALIDATION-2026-12-23.md` and `S4-DEPLOY-ROLLBACK-HOLD-VALIDATION-2026-12-23.md`;
- all 45 current changed/new TS test paths identified by actual Git status.

The resulting 81 unique files all existed. Relative to the 69-case-file initial gate, eight additional S4-related files and four post-review deployment/scheduler/manifest files are included; the existing isolated restore file is rerun with its additional alias/default/SQLite-companion cases. The final count is fresh observed test cases, not a sum of the earlier overlapping task tallies.

This covers S1 CLI/provider error boundaries, S2 TS cross-process revocation and manifest/API contracts, S3 bounded diagnostic/cancellation, S4 standard/protected recovery and isolated restore, fresh-install script safety, scheduler/retention, post-review canonical/default DB and transient companion path reservations, deploy/rollback safety hold, S6 context projection and token-budget accounting, and TS offline/Codex/Luna/provider regressions. Native tests remain separately recorded in `INTEGRATED-NATIVE-VALIDATION-2026-12-23.md`, `OFFLINE-NATIVE-VALIDATION-2026-12-23.md`, and `S2-NATIVE-POLICY-VALIDATION-2026-12-23.md`.

## Exact reproducible command

Use installed local binaries from the checkout root and a fresh isolated fixture environment. Existing Vitest setup additionally creates a private fixture root before each test file. The approved execution supports local tar, Node subprocesses, synthetic fake Codex protocol and controlled fixture SIGKILL; no real service, credential, account, model, deployed runtime, production DB/archive or network was used. Deployment/scheduler effect callbacks are synthetic mocks, not real systemctl/git/shell/network effects. One worker prevents avoidable host load.

```sh
cd /home/memphis/memphis
t=$(mktemp -d /tmp/ogar-final-ts-gate-XXXXXX)
mkdir -p "$t/home" "$t/data" "$t/tmp"
cat > "$t/tests.txt" <<'LIST'
tests/backup.test.ts
tests/cli/vault-init-refuse-nonempty.test.ts
tests/integration/backup-content-drill.test.ts
tests/integration/backup-list-verify.test.ts
tests/integration/backup-restore-drill.test.ts
tests/integration/backup-s4.test.ts
tests/integration/backup-soul-policy.test.ts
tests/integration/credential-package.test.ts
tests/integration/mcp-introspection-contract.test.ts
tests/integration/mcp-require-approval.test.ts
tests/integration/provider-probe-cancellation.test.ts
tests/integration/scheduler-backup.test.ts
tests/integration/vault-setup-restore-guard.test.ts
tests/regression/backup-routing-and-help.test.ts
tests/unit/backup-env-redacted.test.ts
tests/unit/backup-exclude-policy-contract.test.ts
tests/unit/backup-isolated-restore-safety.test.ts
tests/unit/backup-pepper-restore-path.test.ts
tests/unit/backup-pepper-restore-validation.test.ts
tests/unit/backup-publish-atomic.test.ts
tests/unit/backup-restore-cross-device.test.ts
tests/unit/backup-retention-s4.test.ts
tests/unit/backup-runtime-database-restore.test.ts
tests/unit/backup-runtime-database.test.ts
tests/unit/cli-chat-error-projection.test.ts
tests/unit/cli-global-error-projection.test.ts
tests/unit/cli-registry-consistency.test.ts
tests/unit/cli.agent-runtime.test.ts
tests/unit/cli.backup.test.ts
tests/unit/cli.chain-export.test.ts
tests/unit/cli.classify.test.ts
tests/unit/cli.help.test.ts
tests/unit/cli.import-json.test.ts
tests/unit/cli.providers-diagnostics.test.ts
tests/unit/cli.providers-models-list.test.ts
tests/unit/db-snapshot-contract.test.ts
tests/unit/decentralized-llm.adapter.test.ts
tests/unit/deploy-pipeline.test.ts
tests/unit/deploy.command.test.ts
tests/unit/errors.test.ts
tests/unit/gateway.chat-loop.test.ts
tests/unit/http-routes-chat.test.ts
tests/unit/in-process-tool-executor.test.ts
tests/unit/interactive-chat-runtime.test.ts
tests/unit/minimax-h3.test.ts
tests/unit/minimax-inline-tool-parser.test.ts
tests/unit/minimax-inline-toolcall-parser.test.ts
tests/unit/minimax-m31.test.ts
tests/unit/minimax-reasoning-loop.test.ts
tests/unit/ollama-tuning.test.ts
tests/unit/openai-codex.test.ts
tests/unit/orchestration-cascade.test.ts
tests/unit/orchestration-failover.test.ts
tests/unit/orchestration.retry-fallback.test.ts
tests/unit/orchestration.service.test.ts
tests/unit/provider-adapter-defaults.test.ts
tests/unit/provider-diagnostic-routes.test.ts
tests/unit/provider-diagnostics-vault.test.ts
tests/unit/provider-diagnostics.test.ts
tests/unit/provider-health-projection.test.ts
tests/unit/providers.capability-matrix.test.ts
tests/unit/restore-entrypoint-safety.test.ts
tests/unit/rollback-manager.test.ts
tests/unit/runtime-diagnostic-contracts.test.ts
tests/unit/scheduled-backup.test.ts
tests/unit/scheduler-backup-occurrence.test.ts
tests/unit/scheduler-deploy-command.test.ts
tests/unit/scheduler-runtime-status.test.ts
tests/unit/scheduler-v2-hardening.test.ts
tests/unit/scheduler-worker-dispatch.test.ts
tests/unit/self-describe.test.ts
tests/unit/self-restart-engine.test.ts
tests/unit/shared-llm.adapter.test.ts
tests/unit/soul-boot.test.ts
tests/unit/telegram-interactive-agent.test.ts
tests/unit/tier3-cross-process.test.ts
tests/unit/tier3-session-persistence.test.ts
tests/unit/tier3-session.test.ts
tests/unit/tool-manifest.test.ts
tests/unit/tui-host-provider-diagnostic.test.ts
tests/unit/turn-runtime.test.ts
LIST

# These checks read/syntax-check shell scripts, never run destructive work.
git diff --check
bash -n scripts/fresh-install/06-fresh-install-and-restore.sh
bash -n scripts/quarterly-restore-drill.sh
env -i PATH="$PATH" LANG=C.UTF-8 HOME="$t/home" TMPDIR="$t/tmp" \
  MEMPHIS_HOME="$t/data" MEMPHIS_DATA_DIR="$t/data" \
  DATABASE_URL="file:$t/runtime.sqlite" NODE_ENV=test \
  node_modules/.bin/tsc -p tsconfig.json --noEmit
# actual exit 0 for source checks; no TypeScript diagnostics

set -o pipefail
mapfile -t selection < "$t/tests.txt"
env -i PATH="$PATH" LANG=C.UTF-8 HOME="$t/home" TMPDIR="$t/tmp" \
  MEMPHIS_HOME="$t/data" MEMPHIS_DATA_DIR="$t/data" MEMPHIS_ENV_FILE="$t/fixture.env" \
  DATABASE_URL="file:$t/runtime.sqlite" NODE_ENV=test \
  node_modules/.bin/vitest run --reporter=dot --maxWorkers=1 "${selection[@]}" \
  2>&1 | tee "$t/combined.log"
# actual exit 0, 81/81 files, 701/701 cases
```

Actual observed one-run result:

```text
Test Files  81 passed (81)
     Tests  701 passed (701)
  Duration  280.53s (transform 9.97s, setup 2.53s, import 50.16s, tests 201.86s, environment 23ms)
```

No failing suites, failing cases, skips or retries reported. No code/test correction was necessary. Expected negative fixture diagnostics (tar dialect probes, deliberate backup/drill errors and test audit guards) were not test failures.

## Source-stability fingerprint

Fingerprint method both immediately before typecheck/testing and after the full test process completed:

```sh
doc=docs/plans/2026-10-12-memphis-refactor/INTEGRATED-FINAL-TS-VALIDATION-2026-12-23.md
{
  git diff --binary HEAD -- . ":(exclude)$doc"
  git ls-files --others --exclude-standard -- src scripts tests docs crates |
    grep -vxF "$doc" | sort | xargs -r sha256sum
} | sha256sum
```

Includes all tracked diffs and untracked repository source/script/test/docs/crate inputs, with only this new validation document excluded inside that scope. Unrelated untracked build-output and dashboard trees are not gate source inputs and were not accessed. No model or runtime-state data is included in the hash.

Both before and after fingerprints were exactly:

```text
388f89ae9db2e21c21fffe0ab9bbee015a84289c0ee7480325559e729679257bd3
```

Byte comparison exit 0; final `git diff --check` clean. Only this exclusive new validation document is written by the gate.

## Remaining release blockers and limits

- No actual account/model inference, internet-loss experiment, local Qwen acceptance, real billing/context observation or provider/live availability test occurred. Real local-only fallback acceptance (including configured model/context limit, no tools/paid alternatives/replay and honest degraded status) remains separate. Green synthetic tests do not establish local model installation, offline inferencing quality or latency.
- Current native source evidence is in prior native documents, not a newly rebuilt/retested entire native suite here. Existing isolated compiled CLI smoke S4_P0_CLI_OK was performed before subsequent path/deploy hold changes; it was not falsely counted again as a current smoke. Current TS tests do exercise the subsequently hardened path/SQLite and deployment hold logic.
- S4 authenticated protected package v2 improves integrity under independently supplied pepper and binds archive reference, but ordinary standard archive authentication, freshness/replay resistance, trustworthy retention evidence and durable whole-system publication/recovery provenance remain open. No legacy archive was retroactively authenticated or sanitized.
- In-place production restore, deployment and real rollback/scheduled git-pull-build are intentionally held until a reviewed transactional recovery adapter, runtime-wide exclusion, durable crash reconciliation/commit and independent cutover acceptance are achieved. Read-only dry-run planning remains available, not fictional recovery. Historical destructive fresh-install script was syntax/static checked, never invoked. Actual live cutover/approval remains separate.
- Tier-3 cross-process persistence still requires cooperative updated readers/writers and operator-controlled retained-lock recovery; authority parity across all surfaces and already-running effects remain separate. Gateway diagnostic tool forwards a supplied abort signal; real caller-to-turn cancel plumbing and live socket/provider behavior remain separate.
- S6 synthetic context projection and budget accounting are not a claim of actual billed savings, whole long-task continuity/recovery completeness or binding provider account context for a new live request. The overall S1–S9 refactor and production release remain incomplete.

No full repository test run, real account/model or network request, production build/deploy, live restart, live archive/state access, credential handling, commit or push occurred in this final regression gate.
