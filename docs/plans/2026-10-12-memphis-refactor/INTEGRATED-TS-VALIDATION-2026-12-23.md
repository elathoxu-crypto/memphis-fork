# Ogar integrated TypeScript regression gate — 2026-12-23

**Result: GREEN — 597/597 selected tests across 69 distinct files in one run.**

Repository `feat/native-brave-search`, base revision `7a5f7512b7391e5f07351da79bd16656b55df604`. This gate covers the day's combined local dirty TS implementation and related synthetic regressions. It is not a release, a build of deployed artifacts, or a claim that the base revision already contains the changes.

Before starting, both other active source agents confirmed that no touched TypeScript source/test edits were underway: provider validation was native-test-only; independent S4 reviewing was read-only outside a new document. A deterministic fingerprint over version-controlled diffs and untracked source/script/test contents proved identical before the typecheck/test run and after completion. No source was changed by this gate. Other agents' native work and documents are outside that fingerprint.

## Selection and isolation

The selection is the sorted, deduplicated union of:

- 31 changed or new `.test.ts` files from actual Git status;
- 64 unique TS test selectors referenced by the existing S1 CLI/error, S2 revoke, S3 diagnostics, S4 recovery, S6 context and offline TS validation documents.

26 overlap; the union is 69 files. All 69 existed. This includes the actual "today's touched TS" files, rather than adding together old task totals or counting overlapping suites twice. It covers S1 safe errors, S2 cross-process authorization, S3 bounded diagnostic/cancellation, S4 backup/credential/scheduler, and S6 prompt/history/model limits plus TS offline failover and model/provider selection. The crate-level native test suite is separately evidenced.

The run used installed local dependencies and a cleared process environment, private HOME, MEMPHIS_HOME, MEMPHIS_DATA_DIR, SQLite DB, env-file and TMPDIR; existing Vitest isolation additionally creates a fresh fixture before each test-file's application imports. There was one worker (`--maxWorkers=1`) to limit contention on the host. Provider protocol, model responses and all credentials are synthetic fixtures. Real local tar and Node child subprocesses are used for backup and the fake Codex protocol/tier-3 independent-process tests. Their previously demonstrated EPERM restriction was avoided by approved execution of the **exact** synthetic selection with isolated environment. No network/model call, real provider account, real vault/backup/database read, live deployment, production build, commit or push was part of this test. Environment isolation is not a claim of OS-level egress enforcement.

## Exact reproducible commands

From the checkout root, use a fresh scratch directory and save the fixed selection below. This list is the literal deduplicated list actually used, so future changes to Git status or documentation will not change what is being reproduced.

```sh
cd /home/memphis/memphis
t=$(mktemp -d /tmp/ogar-integrated-ts-XXXXXX)
mkdir -p "$t/home" "$t/memphis" "$t/tmp"
cat > "$t/tests.txt" <<'LIST'
tests/cli/vault-init-refuse-nonempty.test.ts
tests/integration/backup-content-drill.test.ts
tests/integration/backup-list-verify.test.ts
tests/integration/backup-restore-drill.test.ts
tests/integration/backup-s4.test.ts
tests/integration/credential-package.test.ts
tests/integration/mcp-introspection-contract.test.ts
tests/integration/mcp-require-approval.test.ts
tests/integration/provider-probe-cancellation.test.ts
tests/integration/scheduler-backup.test.ts
tests/regression/backup-routing-and-help.test.ts
tests/unit/backup-env-redacted.test.ts
tests/unit/backup-exclude-policy-contract.test.ts
tests/unit/backup-pepper-restore-path.test.ts
tests/unit/backup-pepper-restore-validation.test.ts
tests/unit/backup-publish-atomic.test.ts
tests/unit/backup-restore-cross-device.test.ts
tests/unit/backup-retention-s4.test.ts
tests/unit/backup-runtime-database-restore.test.ts
tests/unit/backup-runtime-database.test.ts
tests/unit/cli-chat-error-projection.test.ts
tests/unit/cli-global-error-projection.test.ts
tests/unit/cli.agent-runtime.test.ts
tests/unit/cli.backup.test.ts
tests/unit/cli.chain-export.test.ts
tests/unit/cli.classify.test.ts
tests/unit/cli.import-json.test.ts
tests/unit/cli.providers-diagnostics.test.ts
tests/unit/cli.providers-models-list.test.ts
tests/unit/db-snapshot-contract.test.ts
tests/unit/decentralized-llm.adapter.test.ts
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
tests/unit/runtime-diagnostic-contracts.test.ts
tests/unit/scheduled-backup.test.ts
tests/unit/scheduler-backup-occurrence.test.ts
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
tests/unit/tui-host-provider-diagnostic.test.ts
tests/unit/turn-runtime.test.ts
LIST

# Fingerprint scoped TS/script/test sources, including untracked source files.
{
  git diff --binary -- src scripts tests package.json npm-shrinkwrap.json
  git ls-files --others --exclude-standard -- src scripts tests | sort | xargs -r sha256sum
} | sha256sum > "$t/before.sha"

git diff --check
env -i PATH="$PATH" LANG=C.UTF-8 HOME="$t/home" TMPDIR="$t/tmp" \
  MEMPHIS_HOME="$t/memphis" MEMPHIS_DATA_DIR="$t/memphis" \
  DATABASE_URL="file:$t/runtime.sqlite" NODE_ENV=test \
  node_modules/.bin/tsc -p tsconfig.json --noEmit
# actual exit 0, no TypeScript diagnostics

set -o pipefail
mapfile -t selection < "$t/tests.txt"
env -i PATH="$PATH" LANG=C.UTF-8 HOME="$t/home" TMPDIR="$t/tmp" \
  MEMPHIS_HOME="$t/memphis" MEMPHIS_DATA_DIR="$t/memphis" \
  MEMPHIS_ENV_FILE="$t/fixture.env" DATABASE_URL="file:$t/runtime.sqlite" NODE_ENV=test \
  node_modules/.bin/vitest run --reporter=dot --maxWorkers=1 "${selection[@]}" \
  2>&1 | tee "$t/combined.log"
# actual exit 0

{
  git diff --binary -- src scripts tests package.json npm-shrinkwrap.json
  git ls-files --others --exclude-standard -- src scripts tests | sort | xargs -r sha256sum
} | sha256sum > "$t/after.sha"
cmp -s "$t/before.sha" "$t/after.sha"
# actual exit 0
git diff --check
# actual exit 0
```

Actual source fingerprint both before and after:

```text
e6365d602c2ddf94f89fc8b9bbee015a84289c0ee7480325559e729679257bd3
```

The fingerprint covers the listed tracked changes and discovered untracked sources/scripts/tests, not the user's runtime state, other agents' native source changes, document edits or every file on the machine.

## Observed one-run test result

```text
Test Files  69 passed (69)
     Tests  597 passed (597)
  Duration  215.93s (transform 9.22s, setup 2.22s, import 42.70s, tests 148.55s, environment 18ms)
```

No failing suites, failing cases, skips or retries were reported. No test was counted twice. That is a fresh integrated pass, **not** a sum of the earlier independent S1/S2/S3/S4/offline totals. Expected diagnostic audit-guard messages and deliberately injected negative backup/fault log messages occurred in synthetic scenarios; they were not test failures. Earlier isolated validation documents contain the precise historical sandbox EPERM cases; this combined run used the approved subprocess-capable environment and did not hit those failures.

## What this proves and what it does not

The integrated TS source typechecks and all 597 selected regression cases agree on the combined code currently in the working tree. This reduces risk that today's error boundaries, cross-process grants, diagnostic cap, recovery packaging/scheduling, context projection, provider metadata, cheap-model selection or offline routing changes conflict with one another.

Do not infer that the complete Memphis suite or release gates passed. No full repository test run, new native build, package release, installed/runtime deployment, original compiled S4 CLI drill replay, actual account quota/cost inference, real local-model inference, real internet loss, live revoke/recovery or live socket cancellation was performed by this gate. That older separately scoped compiled S4 CLI fixture remains recorded in `S4-VALIDATION-2026-12-23.md`. The current native and integration acceptance gates remain in their originating validation documents.

Known limits include: persistent grant lock recovery/updated-process coordination, native and TS authorization parity across all surfaces, pending caller-to-gateway-turn cancellation plumbing, live model/context/billing acceptance, separate offline local inference installation/testing, independently approved recovery/restore acceptance, and the remaining unfinished S1–S9 refactor work. These are not erased by green selected tests.

Only this new checkpoint document was written in the repository by the integrated validation pass. No code change was necessary to obtain the passing outcome.
