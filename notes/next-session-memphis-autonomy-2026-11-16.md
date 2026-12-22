# Memphis autonomy continuation — 2026-11-16

## Current authoritative state — safety rollback

The operator asked to understand the existing system and undo changes that
could make it less reliable. The experimental automatic worker has been
disabled, stopped, and removed from the active user-service configuration;
its unit, binary and symlink were moved to the private rollback directory.
The TUI binary was restored to the previously tested version with the
`web_fetch` recovery-read and atomic tool-result fixes and the `/legacy memphis`
prefix fix, but **without** experimental `/resume`. The TUI already open during
the rollback continued to run its older process and was not interrupted.

The main checkout's experimental native recovery code and uncommitted TS
queue/worker changes were restored to their prior source versions, avoiding
the known source-versus-dist mixed-writer state. The P0 native fixes remain.
All removed source, tests and the newer TUI binary were preserved under
`/home/memphis/.memphis-autonomy-baseline-f88dvnxo/rollback-safety-20261116`;
the isolated `/home/memphis/memphis-autonomy-work` also retains the experiments.
The Git index and the unrelated `dashboards/assetto-corsa/` were untouched.

The observed soul-manifest defect predates these changes: both prompt building
and `memphis_soul_read` call `ensure_soul_manifest`, which regenerates and
writes the manifest, preserving only selected fields. An isolated synthetic
`/resume` test showed that custom top-level, identity and boundary fields
were lost. The experiment did not modify the real manifest. A private snapshot
of the current manifest, soul memory and agent profile is in
`identity-snapshot-investigation` within the baseline directory; its files are
individually stable reads, not a coordinated restore set. Do not restore or
rewrite them based only on that snapshot.

A further isolated test used the restored P0 TUI and a normal new chat, rather
than `/resume`: the schema-supported `cognitiveModeUpdatedAt` was removed while
`cognitiveMode` and the synthetic DID survived. TypeScript's manifest writer
preserves that field. Another isolated test showed malformed manifest JSON is
replaced with fresh defaults by the existing native code. Both tests used fake
data; they do not establish loss from the real manifest. The manifest is
distinct from `soul-memory.json`, which carries personality and active-work
context and has separate atomic-write and shared-lock machinery. Do not treat
those files as interchangeable or assume all soul data was lost.

The investigation also reproduced cross-process stale queue state: with a
capacity of one, two independently initialized processes each admitted a task;
one could not finish the other's task and a fresh process recovered two. The
reproduction is private at `.memphis-autonomy-test/queue_cross_process_probe.mts`.
Locking the WAL alone does not make each process's in-memory task map coherent.

An automatic task probe showed `completed` after the model said it could not
create a requested file; the transcript did contain the refusal. Separately,
a v2 checkpoint with missing provider reasoning was repeatedly skipped with
zero recorded attempts and an empty worker `status`. Both were synthetic.
Do not re-enable automatic recovery before fixing the task outcome contract,
visibility of blocked reasons, reasoning continuity and the soul-manifest
write. Do not equate a finished assistant turn with a verified user objective.

At the rollback check, `memphis.service` remained active with PID 747 and
`NRestarts=0`; `memphis-recovery.service` was inactive and its unit absent.
Env, vault state, vault entries and DID matched the earlier snapshot. Soul
manifest, soul memory and profile still matched the snapshot just taken during
this investigation. These comparisons do not prove what happened before that
snapshot or whether an old uncertain external action completed.

After rollback, isolated tests passed: 317 operator tests (one ignored), 194
TUI tests and 12 TypeScript queue/recovery tests. `memphis tui --check-only`
also passed. These checks establish neither objective completion nor safe
automatic replay. The live service and pre-existing TUI were not restarted.

## Verified continuity and homeostasis audit — 2026-11-16

Scope: read-only code/history/live health review, plus isolated synthetic
probes. No deployment, runtime restart, live chat or recovery acknowledgement.
Current local HEAD is `7563248c`; the retained P0 edits above are still present.
Live health returned `healthy`, chain integrity `ready`, 448 checked and zero
invalid; main service PID 747, `NRestarts=0`. Those signals are process/storage
health, not evidence that suspended user objectives are being finished.

### New reproduced native completion defect

The installed P0 TUI (`2e78e02d6185d780bbd6b5c7400189016f5a3f5e9e8ecdf6cd52caa2a6725146`)
was tested against a loopback fake provider with separate private HOME, data
and SQLite for each case. DeepSeek and MiniMax share the relevant native
OpenAI-compatible SSE reader. No external provider was contacted.

| Response | Exit | Checkpoint |
| --- | --- | --- |
| Valid `stop` plus `[DONE]` | 0 | completed |
| Clean HTTP EOF, null finish reason, no `[DONE]` | 0 | completed |
| `length` plus `[DONE]` | 0 | completed |
| Body shorter than declared Content-Length | 2 | interrupted |

The middle two persist partial assistant text as a completed turn. The last
case is a negative control: not all transport failures are misclassified.
The reader accepts EOF at `provider.rs:989`; incomplete finish reasons only
emit an event at 1079 and `ChatCompletion` carries no terminal-state field.
`chat.rs:823` completes any answer without tool calls. Interactive TUI may
warn on the event; a warning does not repair durable completion semantics.

Probe: `/home/memphis/.memphis-autonomy-test/native_stream_completion_probe.py`.
Results: `/home/memphis/.memphis-autonomy-test/native-stream-completion-mtkq3krb/summary.json`.

The cross-process queue probe was also rerun against CURRENT restored main
source, not only the experimental checkout. Result: localA=1, localB=1,
bCouldFinishATask=false, afterRestart=2, distinctTasks=true, with capacity 1.
Script: `.memphis-autonomy-test/queue_cross_process_current_probe.mts`.

### Existing parts and missing connections

- Native context trimming, exact repeated-read deduplication, bounded retry,
  breaker and optional shared persistent token budgets already exist. The
  context guard preserves the latest user request and tool pairing but drops
  older messages and cuts large content. It does not preserve a semantic task
  brief. Its estimate omits reasoning content sent by the MiniMax serializer.
  That omission is source evidence, not a measured live context overflow.
- Native in-memory messages retain provider reasoning; persisted checkpoint
  and reconstructed history do not. MiniMax's official tool-use documentation
  requires retaining the full assistant response when continuing its tool
  loop. Recovery needs a compatible protected state protocol or an explicit
  new planning boundary using verified facts; never invent missing reasoning.
- New native chat loads completed history. A suspended checkpoint contributes
  an ID/tool-status summary, not a full task continuation. Old `running` can
  block a session; review/acknowledgement does not execute the next step.
- `work_items` already provides durable payload, owner, lease, heartbeat and
  results. Do not add a competing task store. However, `leaseNext` at
  `src/infra/storage/sqlite/repositories/work-item-repository.ts:126` performs
  SELECT then unconditional UPDATE without a transaction/CAS; heartbeat and
  complete return a row even when no row was updated. These are static
  concurrency/ownership risks, not observed production duplicate execution.
- `src/infra/work/local-worker-runner.ts:312` completes `chat.generate` when
  generation returns; it does not verify the original user's deliverables.
  Queue startup recovery is wired in bootstrap, but redispatch is distinct
  from resuming the native tool checkpoint at a reconciled boundary.
- `stuck-turns.ts` now detects stale native running checkpoints. However,
  `runtimeWatchFailures` in `scheduler-builtins.ts:77` ignores `failingSlos`
  and decides using health/latest completed spans. An ongoing hang can miss
  this alert path. The watch notifies; it does not recover the task.
- CPU/RAM/disk/PSI/GPU observations are exposed in self-governance status but
  do not control admission or recovery. Existing breakers/admission/budgets
  do control specific resources. `canSelfRecover` is a readiness assessment
  based on integrity/offline/backup conditions, not a restore/resume result.

### Historical conclusion and source comparison

No evidence establishes a formerly complete autonomous task loop that was
lost in one regression. September's HALT audit/chain-format mismatch, October's
test isolation/vault incident and TS/native contract drift, November 7's
interrupted pending work, November 9's checkpoint/resource work (#753), and
November 11's stale-turn detector (#760) show successive repairs at different
boundaries. The historical timeout's 478 messages do not prove its cause.

GitHub API recheck: fork main `6ece19ab2a5573b7183260c507041454ec6c75ae`;
upstream main `e705d8caa670708fcb166b1844d63a8f7e91e252`. Upstream is two
commits ahead without divergence: Brave #761 and audit/postmortem/scanner
work #762 (also Rust dependency changes). Neither supplies native durable
objective resumption. Local source, installed binary and an already running
process remain different evidence surfaces and must be tracked separately.

### Engineering acceptance, not an implemented promise

Build on existing stores and workers: durable objective/constraints/acceptance
evidence -> attempts -> operations -> verified outcomes. Separate model-response
termination, step completion and objective completion. Reconcile unknown
effects before retry; use atomic ownership and reject stale owners. Preserve
identity and original evidence while assembling bounded model context.

Connect fresh progress/resource signals to persisted actions and reasons:
continue, wait-until, recover, or request a necessary operator decision. A
cooldown or unavailable resource must not delete the goal. Operator stop,
permissions and budgets remain authoritative. Do not restore the removed
worker merely because process health is green.

Acceptance must cover process death before/after tool effects and result commit,
provider stalls and incomplete EOF/length, context rollover, competing workers,
resource/429 waits followed by recovery, schema-compatible memory persistence,
and a model declaring success without the requested result. Completion requires
task-appropriate evidence; unknown arbitrary external effects may require human
reconciliation. Long-running operation means durable, renewable progress across
finite calls, including idle/wait states, not infinite inference or retries.

Mazur's definition requires both steering and resistance to losing the capacity
to steer. His receptors/correlator/effectors and resource/homeostat paths are a
useful engineering mapping, not a software certification or consciousness test.
Tokens/credits are resource constraints; they are not physical energy. The
software/host/provider/operator boundary must be explicit when claiming autonomy.

Primary references checked:
- [Mazur, Cybernetyka i charakter, chapter 9](https://autonom.edu.pl/publikacje/mazur_marian/cybernetyka_i_charakter/czlowiek_jako_system_autonomiczny.php)
- [MiniMax M3 tool-use continuity](https://platform.minimax.io/docs/guides/text-m3-function-call)
- [Anthropic, effective harnesses for long-running agents](https://www.anthropic.com/research/effective-harnesses-for-long-running-agents)
- [Anthropic, context engineering](https://www.anthropic.com/research/effective-context-engineering-for-ai-agents)
- [Upstream/fork commit comparison](https://github.com/Memphis-Chains/memphis/compare/6ece19ab2a5573b7183260c507041454ec6c75ae...e705d8caa670708fcb166b1844d63a8f7e91e252)

## Earlier investigation update — historical

All deployment and source-status statements below describe the earlier state
and are superseded by the safety rollback above.

After the deployment described below, an isolated goal-verification probe gave
the resumed model a synthetic request to create a file. The fake provider
answered that it could not create the file, the file was absent, and the
checkpoint was nevertheless marked `completed`. This status represents the
end of the model turn; it does not establish that the user's objective was met.
The completed transcript preserved the refusal, but the worker did not keep
the task open for continuation. The probe was isolated in
`/home/memphis/.memphis-autonomy-test/worker-goal-probe`.

For this reason, `memphis-recovery.service` was subsequently disabled and
stopped with `systemctl --user disable --now`. Immediately before stopping it,
there were no unresolved v2 checkpoints and zero automatic attempts. The
main `memphis.service` remained running with `NRestarts=0`. The installed
unit, binaries and rollback files remain available. Do not re-enable the
worker until a durable task/result contract distinguishes a finished model
turn, an unmet goal and a verified completion, and restart tests cover them.

The original recovery handoff remains `next-session-memphis-recovery-2026-10-14.md`;
its preservation rules and the outstanding S1–S9 acceptance work still apply.
Recheck the service, processes, repository and database state before reporting
them as current. Never clear or acknowledge historical recovery records merely
to make the guard disappear.

## Local deployment

The native TUI binary at `target/debug/memphis-tui` contains the recovery-read
classification and atomic tool-result/checkpoint changes, a fix accepting
both `/legacy recovery list` and `/legacy memphis recovery list`, manual v2
`/resume`, and compatibility with the recovery worker. SHA-256 at deployment:
`cc3a01a8d4f7f7a38e892dd94049c9a60764ca6178c9efd5d9c48bc966208f53`.
An isolated end-to-end test of the latter command returned the fixture recovery
record, and live `memphis tui --check-only --json` reported `ok: true`. At that
check, `memphis.service` was active with `NRestarts=0`; the already open TUI was
still running its previous binary and needs a normal reopen to use the update.

At deployment time, the separate `memphis-recovery.service` was enabled as a dependency of
`memphis.service` and runs `target/debug/memphis-recovery-worker` (SHA-256
`3c0a44110f5db335e3a73bfa437ddf559b0b5a5d8bf0cee6d73986cf0394af89`). It
automatically resumes eligible v2 turns with read-only tools and a durable
three-attempt budget. It was deliberately sent SIGKILL while no v2 turn was
eligible; systemd restarted it with a new PID and `NRestarts=1`. It was then
deliberately restarted once more to install the `status` command, resetting the
restart counter to zero. The main service did not restart. To disable the worker, use
`systemctl --user disable --now memphis-recovery.service`; the unit is
`~/.config/systemd/user/memphis-recovery.service`. To request cancellation of
an automatic turn, run `memphis-recovery-worker cancel <turn-id>`; use
`memphis-recovery-worker status` to see retry/cancellation metadata. The command
symlink launches `bin/memphis-recovery-worker.js`, which loads the installation
environment even when the command is run from another directory.

Backups, hashes and check results are in the private directory
`/home/memphis/.memphis-autonomy-baseline-f88dvnxo`. It also contains SQLite
backup-API snapshots and copies of configuration/vault/DID files. Those copies
were taken while the system was active and are **not** a coordinated restore
set. At the final check, the env file, vault state, vault entries and DID had
the same hashes as the initial snapshot. Do not print their contents or commit
them.

## Source work and boundaries

Source changes in this checkout are uncommitted. The isolated development
worktree is `/home/memphis/memphis-autonomy-work`; preserve the pre-existing
untracked `dashboards/assetto-corsa/`. Do not build into production paths while
testing. Cargo targets for the two source trees must stay separate: sharing a
target caused Cargo to reuse an artifact from the other checkout. The private
targets are `.memphis-autonomy-main-target` and `.memphis-autonomy-target`.

The source contains WAL rotation/recovery and lock repairs; atomic work-item
claims and attempt fencing; and an experimental native `/resume` for new v2
checkpoints. Test evidence includes two real competing claim processes,
SIGKILL during lock ownership and an atomic SQLite transaction, and SIGKILL
after a completed tool result. The latter test resumes a synthetic task without
repeating the already completed shell effect. An isolated TUI-to-fake-provider
test also completed a saved turn and confirmed its old tool tier was preserved.
The worker routes/local runner and TypeScript typecheck passed on the main
source tree. See `docs/worker-and-chat-recovery.md` for the client contract.

The running Node service has **not** been rebuilt or restarted with the TS
queue/worker changes. The deployed TUI binary contains manual `/resume`, but
an already open TUI still uses its older process. Old v1 checkpoints, missing or
unknown tool outcomes, unavailable provider reasoning and an owner not proven
dead require reconciliation. No historical checkpoint was changed to resolved.
Exact matching of previously completed effects cannot establish semantic
idempotence for arbitrary shell commands or remote services.

The recovery worker is deliberately read-only: model requests for writes stop
for review. It cannot complete tasks that require writes. TS worker lease
expiry can still requeue a task after an ambiguous external effect; the attempt
number only fences updates to its work record. Before unattended writes, add
effect-specific reconciliation or idempotency and avoid mixing old and new
queue writers. A cancelled provider request may still consume remote tokens.
Keep the existing vault, identity, memory, and live service intact.

The TUI compatibility bridge may run the TypeScript source directly when `tsx`
is installed, while the long-running Node service and MCP process still use the
older `dist` build. Treat queue-mutating commands as mixed-version operation
until those writers can be coordinated; source changes alone do not establish
that the queue repair is deployed safely.

Latest verification: 332 operator unit tests passed with one ignored, 194 TUI
tests passed, and two worker integration tests used real processes for SIGKILL
and cross-process cancellation. The actual worker binary also passed synthetic
restart and cancellation smokes (both before HTTP headers and during an idle
stream); schema migration on a copied production snapshot preserved checkpoint
and operation counts and passed SQLite integrity. The original unresolved
v1 checkpoints were left untouched.

At the post-deployment read-only check there were five unresolved legacy-format
turns: one running, two interrupted and two blocked. Their unsettled operations
included an unknown `memphis_exec`, an unknown `memphis_web_fetch`, and a
started `memphis_exec` attached to the running turn. Eight additional legacy
operations with no turn association were still marked started, including four
`memphis_exec` and two `memphis_journal`. These are metadata observations, not
proof of whether their side effects occurred. Review `memphis recovery list`
before any acknowledgement; acknowledgement requires the existing local
operator passphrase and must not be bypassed.
