# Ogar final combined S4 P0 gate — 2026-12-23

**Result: GREEN — 200/200 selected regression cases, 31 distinct test files, plus one private compiled CLI scenario.** Source typecheck, shell syntax and whitespace checks passed. This is local implementation evidence for the three independently reviewed P0 fixes, not production release approval or completion of all S4 recovery guarantees.

Repository branch `feat/native-brave-search`, base revision `7a5f7512b7391e5f07351da79bd16656b55df604`. The current dirty working tree contains the protected package authentication v2, isolated-only restore mitigation (in-place disabled), and standard archive legacy verifier exclusion/placement v2 discriminator. Their scoped evidence is in `S4-CREDENTIAL-AUTHENTICATION-VALIDATION-2026-12-23.md`, `S4-RESTORE-ISOLATION-VALIDATION-2026-12-23.md`, and `S4-SOUL-VERIFIER-VALIDATION-2026-12-23.md`. The original independent findings are in `S4-INDEPENDENT-REVIEW-2026-12-23.md`.

All other S4 writers confirmed complete/no active edits before this gate. No production source changes were made in this gate. One stale test-only expectation was corrected with parent coordination as described below. Further separate hardening work was explicitly held until the final source fingerprint was verified, then released to those owners; this checkpoint is bound to the code at this gate, not to later edits.

## Selection and exact integrated test command

The fixed selection is the sorted deduplicated union of all original S4 23 documented TS suites, all added P0 authentication/soul/isolated restore/rollback/fresh-install entrypoint suites, and relevant CLI help/registry workflow tests. All 31 existed. The separately compiled CLI fixture is not counted as a Vitest test or duplicated in the 200 count. Source tests use a cleared environment, private HOME, data home, DB, env-file and TMPDIR; per-test Vitest isolation adds further fixture roots. Tests were executed with one worker; local synthetic subprocess execution was approved because restricted sandboxes previously refused tar and child process fixture operations with EPERM. No real account, production data, live archive, real credential, provider request, deployment, package release or live service operation occurred.

```sh
cd /home/memphis/memphis
t=$(mktemp -d /tmp/ogar-s4-p0-integrated-XXXXXX)
mkdir -p "$t/home" "$t/data" "$t/tmp"
cat > "$t/tests.txt" <<'LIST'
tests/backup.test.ts
tests/integration/backup-content-drill.test.ts
tests/integration/backup-list-verify.test.ts
tests/integration/backup-restore-drill.test.ts
tests/integration/backup-s4.test.ts
tests/integration/backup-soul-policy.test.ts
tests/integration/credential-package.test.ts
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
tests/unit/cli-registry-consistency.test.ts
tests/unit/cli.backup.test.ts
tests/unit/cli.help.test.ts
tests/unit/db-snapshot-contract.test.ts
tests/unit/restore-entrypoint-safety.test.ts
tests/unit/rollback-manager.test.ts
tests/unit/scheduled-backup.test.ts
tests/unit/scheduler-backup-occurrence.test.ts
tests/unit/scheduler-runtime-status.test.ts
tests/unit/scheduler-v2-hardening.test.ts
tests/unit/scheduler-worker-dispatch.test.ts
LIST

# Check before running any suite. These syntax checks do NOT invoke the
# disabled historical fresh-install script.
git diff --check
bash -n scripts/fresh-install/06-fresh-install-and-restore.sh
bash -n scripts/quarterly-restore-drill.sh
env -i PATH="$PATH" LANG=C.UTF-8 HOME="$t/home" TMPDIR="$t/tmp" \
  MEMPHIS_HOME="$t/data" MEMPHIS_DATA_DIR="$t/data" DATABASE_URL="file:$t/runtime.sqlite" \
  NODE_ENV=test node_modules/.bin/tsc -p tsconfig.json --noEmit
# actual exit 0 and no TypeScript diagnostics; syntax checks exit 0

# Initial run: exact literal selection, no repeated files.
mapfile -t selection < "$t/tests.txt"
set -o pipefail
env -i PATH="$PATH" LANG=C.UTF-8 HOME="$t/home" TMPDIR="$t/tmp" \
  MEMPHIS_HOME="$t/data" MEMPHIS_DATA_DIR="$t/data" MEMPHIS_ENV_FILE="$t/fixture.env" \
  DATABASE_URL="file:$t/runtime.sqlite" NODE_ENV=test \
  node_modules/.bin/vitest run --reporter=dot --maxWorkers=1 "${selection[@]}" \
  2>&1 | tee "$t/combined.log"
# initial: 199/200, 30/31 files (one obsolete CLI fixture expectation)

# Final repeat after the single owner-coordinated regression-test correction.
r="$t/final-run"
mkdir -p "$r/home" "$r/data" "$r/tmp"
env -i PATH="$PATH" LANG=C.UTF-8 HOME="$r/home" TMPDIR="$r/tmp" \
  MEMPHIS_HOME="$r/data" MEMPHIS_DATA_DIR="$r/data" MEMPHIS_ENV_FILE="$r/fixture.env" \
  DATABASE_URL="file:$r/runtime.sqlite" NODE_ENV=test \
  node_modules/.bin/vitest run --reporter=dot --maxWorkers=1 "${selection[@]}" \
  2>&1 | tee "$t/combined-final.log"
```

Observed results:

```text
Initial gate: 30/31 files, 199/200 tests, 145.28s, exit 1
Final gate:   31/31 files, 200/200 tests, 140.10s, exit 0
```

The initial failure was exactly `tests/unit/cli.backup.test.ts:49`, which expected legacy `backup --restore <id> --yes` to overwrite the active fixture chain successfully. This was the old dangerous behavior intentionally removed by the P0 restore mitigation. It failed through the safe CLI error boundary, not because of a tar/subprocess crash or credential-authentication defect. With parent confirmation, the **only test edit** in this gate replaced the old expectation with explicit refusal/no original overwrite, followed by successful `backup restore <id> --into <fresh> --yes` and assertions of isolated output, correct recovered chain and unchanged active fixture. Existing list/create/clean assertions remain. The full 31-file selection was then rerun, not merely the one affected test. No production code was changed to obtain the green outcome. No failures or skips remain.

## Source-stability fingerprint

Fingerprint method (tracked source/script/test diff + untracked source/script/test content, package files included):

```sh
{
  git diff --binary -- src scripts tests package.json npm-shrinkwrap.json
  git ls-files --others --exclude-standard -- src scripts tests | sort | xargs -r sha256sum
} | sha256sum
```

Initial before first run: `8ae2b65f8bb7c7ec0725f68fbb4e6e7108d549abb3f70a4b0552d301e1b2d6c8`.

After the authorized test-only correction / before final run and after final run, private compiled smoke and before releasing source coordination: both exactly `411ba29c42903f3295518594e22fd3edb652ec6037c630d18547ba8d7da94702`. Comparison exit 0; Git diff check clean. This fingerprint covers the listed TS/script/test scope, not unrelated native work, document changes, or runtime data. The typecheck excludes tests by tsconfig and no production code changed between its successful check, private compile and final green suite.

## Private compiled CLI cross-slice smoke

The existing `tests/integration/backup-recovery-cli.mts` covers authenticated credential v2, wrong-operator denial and downgraded legacy v1 verify/drill refusal, then positive authenticated verification. It previously stopped after implicit in-place restore refusal. In **an external temporary copy only**, the fixture was extended for the combined gate: synthetic legacy Tier-2 verifier and editor swap; standard v2-redacted-policy format and reenrollment marker; valid protected pair explicitly incomplete because legacy verifier omitted; actual populated fresh-target refusal; successful explicit fresh `--into` restore; recovered historical runtime/case SQLite rows while an extra committed row remains in the original active fixture; recovered chain/DID/redacted policy match, protected files absent, dotenv not applied, original fixture bytes unchanged, no egress-denial marker. The private fixture still has the original network-denial hook and runs real compiled CLI subprocesses without using genuine data/credentials. This is not a real service startup.

Compile and run from a private build, no shared `dist/` or production edits:

```sh
cd /home/memphis/memphis
b="$t/private-build"
mkdir -p "$b/home" "$b/tmp" "$b/tests/integration"
cp package.json "$b/package.json"
cp -a bin scripts "$b/"
ln -s "$PWD/node_modules" "$b/node_modules"
ln -s "$PWD/crates" "$b/crates"
ln -s "$PWD/tests/helpers" "$b/tests/helpers"
cp tests/integration/backup-recovery-cli.mts "$b/tests/integration/backup-recovery-final.mts"
# Apply the patch in the next block ONLY to that private copy.

env -i PATH="$PATH" LANG=C.UTF-8 HOME="$b/home" TMPDIR="$b/tmp" \
  MEMPHIS_HOME="$b/home/.memphis" MEMPHIS_DATA_DIR="$b/home/.memphis" \
  DATABASE_URL="file:$b/home/runtime.sqlite" NODE_ENV=test \
  node_modules/.bin/tsc -p tsconfig.json --outDir "$b/dist"
# actual exit 0; existing compiled native bridge used read-only

cd "$b"
env -i PATH="$PATH" LANG=C.UTF-8 HOME="$b/home" TMPDIR="$b/tmp" \
  MEMPHIS_HOME="$b/home/.memphis" MEMPHIS_DATA_DIR="$b/home/.memphis" \
  DATABASE_URL="file:$b/home/runtime.sqlite" NODE_ENV=test \
  node --import tsx "$b/tests/integration/backup-recovery-final.mts"
```

Exact temporary-only fixture changes (apply to the copy, not repository source):

```diff
--- backup-recovery-cli.mts
+++ backup-recovery-final.mts
@@ -1,6 +1,7 @@
 // Run from a private build with node --import tsx. Never inherits the host environment.
 import assert from 'node:assert/strict';
 import { spawnSync } from 'node:child_process';
+import { createHash } from 'node:crypto';
 import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
 import { tmpdir } from 'node:os';
 import { join, resolve } from 'node:path';
@@ -16,6 +17,18 @@
 const runtime = join(root,'database','memphis.db');
 const cli = resolve('bin/memphis.js');
 const fixture = writeCredentialPackageFixture(data);
+const syntheticLegacyVerifier = createHash('sha256').update('synthetic-legacy-tier2-only').digest('hex');
+const now = '2026-12-01T10:00:00.000Z';
+const legacyPolicy = {
+  schemaVersion:1,generatedAt:now,
+  identity:{agentName:'fixture',ownerName:'test',runtimeMode:'test',createdAt:now},
+  capabilities:{tools:[],chains:['journal'],channels:[],providers:[],rustBridge:false},
+  boundaries:{tier0:{auth:'none',scope:'fixture'},tier1:{auth:'none',scope:'fixture'},tier2:{auth:'passphrase',scope:'fixture'}},
+  evolution:{autoApproveReflections:false,requirePassphraseForTier2:true,passphraseHash:syntheticLegacyVerifier,tier2AuthMode:'separate',snapshotBeforeEvolution:true},
+  mode:'paranoid',trustRules:[{tool:'memphis_journal',autoApprove:false,addedAt:now}],
+};
+writeFileSync(join(data,'config/soul-manifest.json'),JSON.stringify(legacyPolicy));
+writeFileSync(join(data,'config/.soul-manifest.json.swp'),JSON.stringify(legacyPolicy));
 writeBackupChain(data);
 mkdirSync(join(data,'embed'));
 mkdirSync(join(root,'database'));
@@ -43,7 +56,7 @@
     cwd:root,env:{...env,...override},encoding:'utf8',timeout:240000,
   });
   const output = child.stdout + child.stderr;
-  for (const value of [fixture.plaintext,fixture.seedHex,fixture.pepper,fixture.passphrase,'synthetic-omitted']) {
+  for (const value of [fixture.plaintext,fixture.seedHex,fixture.pepper,fixture.passphrase,'synthetic-omitted',syntheticLegacyVerifier]) {
     assert(!output.includes(value),'unsafe CLI output');
   }
   if (child.status !== (success ? 0 : 1)) throw new Error(args[0]+' exit '+child.status+' '+child.signal+' '+child.error?.message+' '+output.slice(-1200));
@@ -62,8 +75,11 @@
     connection.exec("CREATE TABLE sessions (body TEXT); INSERT INTO sessions VALUES ('pending')");
   }
   db.exec('CREATE TABLE tool_permissions(tool_name TEXT, policy TEXT)');
-  const before = ['vault-state.json','vault-entries.json','did.json','config/operator.json','chains/journal/000001.json'].map(name=>[name,readFileSync(join(data,name))] as const);
+  const before = ['vault-state.json','vault-entries.json','did.json','config/operator.json','config/soul-manifest.json','config/.soul-manifest.json.swp','chains/journal/000001.json'].map(name=>[name,readFileSync(join(data,name))] as const);
+  const envBefore = readFileSync(join(root,'.env'));
   const created = run(['create','--tag','scheduled']);
+  assert.equal(created.recoveryFormat,'memphis-standard-backup-v2-soul-policy');
+  assert.equal(created.legacyTier2ReenrollmentRequired,true);
   const archive = created.backupPath;
   assert.equal(created.dbSnapshot.snapshotted.length,2);
   assert.equal(run(['verify',archive]).valid,true);
@@ -94,13 +110,45 @@
   assert.equal(drill.blocksChecked,1);
   assert.equal(drill.databasesChecked,2);
   assert.equal(drill.credentialRecovery,'verified');
-  assert.equal(JSON.parse(readFileSync(archive+'.recovery-set.json','utf8')).complete,true);
+  assert.equal(drill.legacyTier2ReenrollmentRequired,true);
+  assert.equal(JSON.parse(readFileSync(archive+'.recovery-set.json','utf8')).complete,false);
   assert.equal(run(['list','--verify']).summary.corrupt,0);
   assert(run(['clean','--tag','scheduled','--keep','0','--dry-run']).protected.includes(created.file));
   run(['restore',archive,'--yes'],false);
+  const populated = join(root,'existing-recovery');
+  mkdirSync(populated,{mode:0o700});
+  const marker = join(populated,'sentinel');
+  writeFileSync(marker,'fixture-preserved');
+  run(['restore',archive,'--into',populated,'--yes'],false);
+  assert.equal(readFileSync(marker,'utf8'),'fixture-preserved');
+  // Another committed WAL row must remain in the active fixture, but
+  // the recovered DB contains only the historical archive snapshot.
+  db.prepare('INSERT INTO sessions VALUES (?)').run('after-backup');
+  const fresh = join(root,'isolated-recovery');
+  const restored = run(['restore',archive,'--into',fresh,'--yes']);
+  assert.equal(restored.isolated,true);
+  assert.equal(restored.preRestoreBackup,null);
+  assert.equal(restored.restoredPath,join(fresh,'data'));
+  assert.equal(restored.runtimeDatabasePath,join(fresh,'data','runtime','memphis.db'));
+  const recoveredDb = new Database(restored.runtimeDatabasePath,{readonly:true,fileMustExist:true});
+  const recoveredCases = new Database(join(restored.restoredPath,'case-index.sqlite'),{readonly:true,fileMustExist:true});
+  try {
+    assert.deepEqual(recoveredDb.prepare('SELECT body FROM sessions').all(),[{body:'pending'}]);
+    assert.deepEqual(recoveredCases.prepare('SELECT body FROM sessions').all(),[{body:'pending'}]);
+  } finally { recoveredDb.close(); recoveredCases.close(); }
+  for (const path of ['vault-state.json','vault-entries.json','config/operator.json','.env','config/.soul-manifest.json.swp','.memphis-recovery-soul-policy.json']) {
+    assert(!existsSync(join(restored.restoredPath,path)),'unexpected protected or unmaterialized file');
+  }
+  const recoveredPolicy = JSON.parse(readFileSync(join(restored.restoredPath,'config/soul-manifest.json'),'utf8'));
+  const {passphraseHash:_removedHash,...evolution} = legacyPolicy.evolution;
+  assert.deepEqual(recoveredPolicy,{...legacyPolicy,evolution});
+  assert.deepEqual(readFileSync(join(restored.restoredPath,'chains/journal/000001.json')),readFileSync(join(data,'chains/journal/000001.json')));
+  assert.deepEqual(readFileSync(join(restored.restoredPath,'did.json')),readFileSync(join(data,'did.json')));
+  assert(!readFileSync(join(restored.restoredPath,'.env-redacted'),'utf8').includes('synthetic-omitted'));
+  assert.deepEqual(readFileSync(join(root,'.env')),envBefore);
   assert.equal(readdirSync(join(data,'backups')).filter(file=>file.endsWith('.tar.gz')).length,1);
   for (const [name,bytes] of before) assert.deepEqual(readFileSync(join(data,name)),bytes);
   assert(!existsSync(join(root,'network-attempt')));
-  assert.equal(db.prepare('SELECT count(*) FROM sessions').pluck().get(),1);
-  console.log('S4_CLI_OK');
+  assert.equal(db.prepare('SELECT count(*) FROM sessions').pluck().get(),2);
+  console.log('S4_P0_CLI_OK');
 } finally { db.close(); cases.close(); }
```

Actual private compiled smoke result, exit 0:

```text
create 0
verify 0
export-credentials 1
export-credentials 0
verify-credentials 1
drill 1
verify-credentials 0
drill 0
list 0
clean 0
restore 1
restore 1
restore 0
S4_P0_CLI_OK
```

Negative exits are expected: wrong operator credential, downgraded v1 protected verify/drill, implicit unsafe restore, populated explicit destination. Final explicit fresh recovery succeeds. Fixture command output is checked for absence of synthetic values/omitted verifier; private output has no protected state or original verifier. The original fixture snapshot and intentional later committed runtime row remain intact, the existing target sentinel is untouched, and the fixture network-attempt marker is absent. Local Node child subprocesses used the fixture-level egress-denial hook (no claim of host-level egress sandboxing).

## Remaining release and independent acceptance gate

P0 repairs are green in combined fixture scope, not proof of a complete S4 V08/V09 recovery release.

- Complete protected package authentication v2 is keyed to independently supplied external pepper and binds its own archive reference; ordinary standard archives by themselves remain checksum/integrity-only, not independently authenticated media. Freshness/anti-replay, trusted latest-generation identity, and malicious storage modification remain P1.
- Retention evidence and verification-record provenance remain unkeyed; coordinated durable publication/cleanup, retained last truly trusted recovery set, storage race defense and all parent-directory crash durability remain separate work. The v2 retention allowlist alone does not authenticate evidence.
- Isolated fresh recovery is intentionally not an installed runtime or production cutover. A shared exclusive runtime maintenance boundary, durable live replacement/reconciliation journal or generation-pointer commit, startup safety and hardware power-loss matrix remain required before in-place recovery can be considered. Historical destructive rollback/fresh-install flow stays blocked. Live cutover/restore requires directly reviewed approval and separate fixture-host acceptance; never use the recovered output as authority to erase original data.
- Legacy verifier copies are not retroactively made safe; they were not inspected/deleted. The new redacted archive's separate-auth mode requires reenrollment; true authenticated paired credential verification does not imply complete legacy gate restoration. No silent older-format downgrade.
- Do not infer completion of chain/index/SQLite cross-store semantic snapshot epoch, OS-level egress-denial guarantee, all filesystem/path-race handling, or all P1 independent-review findings from synthetic tests.

Only the approved test-fixture update plus this new validation document were written to the checkout during this combined gate. The temporary external smoke extension and private build were outside the repo. No production source change, live deployment, live archive access/deletion, actual account or credential handling, real network/model call, commit or push occurred.
