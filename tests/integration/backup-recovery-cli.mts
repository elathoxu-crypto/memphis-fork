// Run from a private build with node --import tsx. Never inherits the host environment.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import Database from 'better-sqlite3';

import { writeBackupChain } from '../helpers/backup-chain.js';
import { writeCredentialPackageFixture } from '../helpers/credential-package-fixture.js';

const root = mkdtempSync(join(tmpdir(), 'memphis-s4-cli-'));
const data = join(root, 'state');
const packageDir = join(root, 'protected');
const runtime = join(root, 'database', 'memphis.db');
const cli = resolve('bin/memphis.js');
const fixture = writeCredentialPackageFixture(data);
writeBackupChain(data);
mkdirSync(join(data, 'embed'));
mkdirSync(join(root, 'database'));
writeFileSync(
  join(data, 'embed/index-v1.json'),
  '{"version":2,"dim":2}\n{"id":"a","text":"fixture","vector":[0,1]}\n',
);
writeFileSync(join(data, '.first-run-checks'), '2026-12-01T00:00:00.000Z');
writeFileSync(join(root, 'package.json'), JSON.stringify({ name: '@memphis-chains/memphis' }));
writeFileSync(join(root, '.env'), 'DEFAULT_PROVIDER=minimax\nFIXTURE_PRIVATE=synthetic-omitted\n');
const offline = join(root, 'offline.cjs');
writeFileSync(
  offline,
  [
    "const deny = () => { require('node:fs').writeFileSync('network-attempt','denied'); throw new Error('offline') };",
    "require('node:net').Socket.prototype.connect = deny;",
    "require('node:dgram').createSocket = deny;",
    "require('node:dns').lookup = deny;",
    'global.fetch = deny;',
  ].join('\n'),
);
const env = {
  ...fixture.rawEnv,
  PATH: process.env.PATH,
  HOME: root,
  TMPDIR: root,
  NODE_ENV: 'production',
  MEMPHIS_RUNTIME_ROOT: root,
  MEMPHIS_ENV_FILE: join(root, '.env'),
  MEMPHIS_SECURITY_AUDIT_LOG_PATH: join(root, 'audit.jsonl'),
  MEMPHIS_LOG_FILE: join(root, 'cli.log'),
  DATABASE_URL: 'file:' + runtime,
  RUST_CHAIN_BRIDGE_PATH: resolve('crates/memphis-napi'),
  NODE_OPTIONS: '--require=' + offline,
};
function run(args: string[], success = true, override = {}) {
  const child = spawnSync(process.execPath, [cli, 'backup', ...args, '--json'], {
    cwd: root,
    env: { ...env, ...override },
    encoding: 'utf8',
    timeout: 240000,
  });
  const output = child.stdout + child.stderr;
  for (const value of [
    fixture.plaintext,
    fixture.seedHex,
    fixture.pepper,
    fixture.passphrase,
    'synthetic-omitted',
  ]) {
    assert(!output.includes(value), 'unsafe CLI output');
  }
  if (child.status !== (success ? 0 : 1))
    throw new Error(
      args[0] +
        ' exit ' +
        child.status +
        ' ' +
        child.signal +
        ' ' +
        child.error?.message +
        ' ' +
        output.slice(-1200),
    );
  console.log(args[0], child.status);
  if (!success) return;
  const result = JSON.parse(child.stdout);
  assert(result.ok);
  return result;
}
const db = new Database(runtime);
const cases = new Database(join(data, 'case-index.sqlite'));
try {
  for (const connection of [db, cases]) {
    connection.pragma('journal_mode = WAL');
    connection.pragma('wal_autocheckpoint = 0');
    connection.exec("CREATE TABLE sessions (body TEXT); INSERT INTO sessions VALUES ('pending')");
  }
  db.exec('CREATE TABLE tool_permissions(tool_name TEXT, policy TEXT)');
  const before = [
    'vault-state.json',
    'vault-entries.json',
    'did.json',
    'config/operator.json',
    'chains/journal/000001.json',
  ].map((name) => [name, readFileSync(join(data, name))] as const);
  const created = run(['create', '--tag', 'scheduled']);
  const archive = created.backupPath;
  assert.equal(created.dbSnapshot.snapshotted.length, 2);
  assert.equal(run(['verify', archive]).valid, true);
  run(['export-credentials', packageDir, '--archive', archive], false, {
    MEMPHIS_OPERATOR_PASSPHRASE: 'wrong-fixture',
  });
  assert(!existsSync(packageDir));
  const exported = run(['export-credentials', packageDir, '--archive', archive]);
  assert.equal(exported.entriesDecrypted, 2);
  assert.equal(exported.format, 'memphis-credential-recovery-v2');
  const packageManifestPath = join(packageDir, 'manifest.json');
  const authenticatedManifest = readFileSync(packageManifestPath);
  const legacyManifest = JSON.parse(authenticatedManifest.toString()) as Record<string, unknown>;
  delete legacyManifest.authentication;
  try {
    // Removing the MAC with a matching old schema cannot re-enable restore.
    writeFileSync(
      packageManifestPath,
      JSON.stringify({
        ...legacyManifest,
        schemaVersion: 1,
        format: 'memphis-credential-recovery-v1',
      }),
    );
    run(['verify-credentials', packageDir], false);
    run(['drill', archive, '--credential-package', packageDir], false);
    assert(
      !existsSync(archive + '.recovery-set.json'),
      'unverified legacy package cannot mark recovery complete',
    );
  } finally {
    writeFileSync(packageManifestPath, authenticatedManifest);
  }
  const verifiedPackage = run(['verify-credentials', packageDir]);
  assert.equal(verifiedPackage.entriesDecrypted, 2);
  assert.equal(verifiedPackage.format, 'memphis-credential-recovery-v2');
  const drill = run(['drill', archive, '--credential-package', packageDir]);
  assert.equal(drill.credentialPackage.entriesDecrypted, 2);
  assert.equal(drill.credentialPackage.identityMatched, true);
  assert.equal(drill.indexesChecked, 1);
  assert.equal(drill.blocksChecked, 1);
  assert.equal(drill.databasesChecked, 2);
  assert.equal(drill.credentialRecovery, 'verified');
  assert.equal(JSON.parse(readFileSync(archive + '.recovery-set.json', 'utf8')).complete, true);
  assert.equal(run(['list', '--verify']).summary.corrupt, 0);
  assert(
    run(['clean', '--tag', 'scheduled', '--keep', '0', '--dry-run']).protected.includes(
      created.file,
    ),
  );
  run(['restore', archive, '--yes'], false);
  assert.equal(
    readdirSync(join(data, 'backups')).filter((file) => file.endsWith('.tar.gz')).length,
    1,
  );
  for (const [name, bytes] of before) assert.deepEqual(readFileSync(join(data, name)), bytes);
  assert(!existsSync(join(root, 'network-attempt')));
  assert.equal(db.prepare('SELECT count(*) FROM sessions').pluck().get(), 1);
  console.log('S4_CLI_OK');
} finally {
  db.close();
  cases.close();
}
