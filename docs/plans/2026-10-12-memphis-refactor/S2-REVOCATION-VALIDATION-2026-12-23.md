# Ogar validation checkpoint — S2.3 cross-process revocation (P0)

Date: 2026-12-23. Local repository branch `feat/native-brave-search`, base revision `7a5f7512b7391e5f07351da79bd16656b55df604`. This is evidence for the **dirty working-tree TypeScript fix**, not the base commit alone. Unrelated S4, native Rust, provider and other agent work preserved. Original finding: `OGAR-INDEPENDENT-REVIEW-2026-12-23.md`, S2.3/V05.

## Finding and repair

Previously the module hydrated its tier-3 sessions and revocation epoch once, then authorized from the process-local map and persisted the entire map on any mutation. An already-running process could retain grants after another process revoked them, and a later unrelated write could restore a revoked grant. Persistence warnings were swallowed, so callers could report successful revocation despite failed durability.

The repair is scoped to `src/security/tier3-session.ts` and `src/security/tier3-session-persistence.ts`, plus dedicated fixtures/tests. No changes were made to live authorization state or any credentials.

- A fresh disk snapshot is authoritative for every persistent-mode authorization lookup, including aggregate/list and derived env-override checks. Cached grants are never a fallback for corrupt, unreadable or transaction-locked state.
- Cooperating updated TS writers serialize each grant, individual revoke and global revoke under the shared directory lock `tier3-sessions.json.lock`. Each transaction reads the latest strict envelope, performs only its mutation, and persists the resulting map/epoch. The old in-process map is not written back.
- Strict mutation mode distinguishes a missing file from corrupt/unreadable contents, propagates I/O or write failure, fsyncs file data and the directory entry, and returns success only after the transaction finishes. Valid legacy schema-1 entries continue to migrate without extending original time bounds; schema-2 bindings and epoch checks remain.
- Expiry cleanup re-reads under the same lock and durably prunes only expired grants, without deleting a replacement grant or resurrecting an unrelated grant. Timer callbacks consult the authoritative state; previously expired and durably removed records cannot reappear merely through a later clock rollback.
- Grant failure returns a blocked outcome with `persistence-unavailable`. Individual/global revocation failure throws an explicit not-confirmed error, and does not emit a successful revocation audit. A crash or ambiguous write retains the lock instead of accidentally admitting an unconfirmed grant.
- The lock is also checked by authorization readers. Readers deny while a transaction is visible rather than falling back to an old cache. Authorization snapshots are point-in-time; this is not cancellation of actions already authorized and executing.

## Regression evidence

Run from the checkout root using local installed binaries and a fresh private home. Temporary directory names varied between runs. The test setup supplies additional isolated per-test paths. No network, actual model call, real credentials, production authorization state, or live lock is used by these commands.

```sh
cd /home/memphis/memphis
t=$(mktemp -d)
env -i PATH="$PATH" LANG=C.UTF-8 HOME="$t" TMPDIR="$t" \
  MEMPHIS_HOME="$t/.memphis" DATABASE_URL="file:$t/runtime.sqlite" NODE_ENV=test \
  node_modules/.bin/vitest run \
  tests/unit/tier3-cross-process.test.ts \
  tests/unit/tier3-session.test.ts \
  tests/unit/tier3-session-persistence.test.ts \
  tests/unit/self-describe.test.ts \
  tests/unit/self-restart-engine.test.ts
```

Actual final five-file run: exit 0, **66/66** passed (4+21+24+9+8). The restricted executor had previously blocked subprocess creation in other private fixtures; the approved narrower execution of this synthetic subprocess suite was needed to exercise actual separate Node processes. The worker `tests/helpers/tier3-concurrency-worker.mts` checks that it is in a test-only home and exchanges JSON over stdin/stdout with the parent. Operator passphrase/hash and state are synthetic.

Four actual cross-process tests in `tests/unit/tier3-cross-process.test.ts` establish:

1. Process A holds Alice and Charlie; process B revokes Alice; stale process A issues Bob without first refreshing its public lookup. Alice cannot reappear; Bob and unaffected Charlie remain visible.
2. Global revoke advances the epoch; the already-running process denies old grants and lists no active grant. A subsequent fresh grant is issued under the new epoch and visible to both processes.
3. Concurrent requests either serialize or fail closed on contention. Every grant whose request returned success remains in the authoritative list, and unsuccessful operations report the persistence error rather than fictional success.
4. Deterministic temp-path write failure (a fixture directory replacing the temporary file) leaves original canonical bytes unchanged and retains the lock; cached authorization is denied. Corrupt canonical bytes remain untouched and cause new grants to be denied. No successful revoke-all audit or successful Bob grant audit appears. Only a **synthetic fixture lock** is removed later in that test to exercise corruption separately.

The existing 62 regression cases cover grant/passphrase/rate limit, TTL/lifecycle, surface/actor scope, durable revocation and migration, persisted grant validation, self-description and self-restart permission checks.

Additional test added after the five-suite run:

```sh
t=$(mktemp -d)
env -i PATH="$PATH" LANG=C.UTF-8 HOME="$t" TMPDIR="$t" \
  MEMPHIS_HOME="$t/.memphis" DATABASE_URL="file:$t/runtime.sqlite" NODE_ENV=test \
  node_modules/.bin/vitest run tests/unit/tier3-session.test.ts \
  -t 'durably removes an expired grant'
```

Actual exit 0: **1/1 selected case passed** (21 unselected cases skipped). Test expires the grant, checks denial, rolls the fake clock back to before the original expiry and checks denial again. This demonstrates durable expiry cleanup, not general resilience to attack on the host clock.

**67 distinct selected tests passed**, with repeat runs not double-counted. This is not the whole repository test suite.

Source checks:

```sh
node_modules/.bin/tsc -p tsconfig.json --noEmit
# exit 0 after final source edits
node_modules/.bin/eslint --no-cache \
  src/security/tier3-session.ts src/security/tier3-session-persistence.ts \
  tests/unit/tier3-cross-process.test.ts tests/helpers/tier3-concurrency-worker.mts
# exit 0; legacy .eslintignore notice only
git diff --check
# clean
```

## Retained lock: intentional fail-closed operator recovery

**Do not auto-reclaim or blindly remove this lock.** Directory age, a guessed PID, reboot, lack of a running process, or an apparently readable JSON file is not proof of a completed transaction. A rename may have published a grant or revocation before a later fsync/lock-removal error. The caller was not told success. Retaining the lock prevents that uncertain state from becoming authorization authority.

Future recovery requires a separate explicit operator-approved, offline operation:

1. Stop all cooperating Memphis authorization writers and legacy writers against that store; establish that no writer can resume or race the recovery. Preserve the canonical envelope, retained lock, temporary file if present, and audit evidence securely, without exposing grant data or credentials.
2. Inspect the state and failure cause offline. Establish the highest known trusted revocation epoch. Do not recover old active grants from a possibly ambiguous transaction and do not silently reset an untrusted/unknown epoch. If the evidence is insufficient, keep access denied and escalate to an operator-led recovery plan.
3. Invalidate **all** earlier elevation grants. Under exclusive operator control, commit a validated empty schema-2 envelope with a new safe epoch greater than every trusted prior epoch. Require atomic replacement and file plus parent-directory durability. Verify the committed envelope. Do not apply a generic live restore or overwrite an unrelated state location.
4. Only after the revocation state is confirmed, explicitly remove the retained lock while writers remain stopped. Restart updated processes, verify no prior grant authorizes, and require a new passphrase-gated elevation when needed.

No production recovery was attempted; this is a required future safety procedure, not a claim that the current application has a dedicated recovery CLI.

## Limitations and remaining release gate

The repair protects cooperating updated TypeScript processes sharing the same persistent path. Explicitly disabled persistence remains process-local; unupdated binaries or external direct writers do not honor this lock. It does not establish resistance to a malicious same-UID filesystem writer or filesystem rollback, native Rust authority parity, session or tool authorization snapshots already exported into a running turn, global revocation wiring on all logout surfaces, or cancellation of already-authorized side effects. These are separate S2 audit/implementation gates.

No deployment, service stop/restart, changes to real grant files, real operator passphrase use, live revocation or live fault injection occurred. Before acceptance, independently review the code and coordinated-update requirements; obtain separate authorization for a safe live test. The scope-specific local regression is green, not proof of the complete S2 stage or the deployed system.
