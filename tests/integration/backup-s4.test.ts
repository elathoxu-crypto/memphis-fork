import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { gzipSync } from 'node:zlib';

import Database from 'better-sqlite3';
import { expect, it, vi } from 'vitest';

import { readRecoveryArchive } from '../../scripts/recovery-archive.mjs';
import {
  isNetworkEgressDisabledInContext,
  withNetworkEgressDisabled,
} from '../../src/infra/backup/network-egress.js';
import {
  createBackup,
  drillBackup,
  restoreBackup,
  verifyBackup,
} from '../../src/infra/cli/commands/backup.js';
import { writeBackupChain } from '../helpers/backup-chain.js';

function setup() {
  const root = mkdtempSync(join(tmpdir(), 'memphis-s4-'));
  const source = join(root, 'source');
  const target = join(root, 'destination');
  mkdirSync(target);
  const marker = join(target, 'sentinel');
  writeFileSync(marker, 'original');
  const block = writeBackupChain(source);
  const runner = (extra: string[] = []) =>
    spawnSync(
      process.execPath,
      [resolve('scripts/scheduled-backup-runner.mjs'), '--data-dir', source, ...extra],
      { cwd: root, env: { PATH: process.env.PATH, HOME: root, TMPDIR: root }, encoding: 'utf8' },
    );
  return { root, source, target, marker, block, runner };
}
function checksum(file: string) {
  const digest = createHash('sha256').update(readFileSync(file)).digest('hex');
  writeFileSync(file + '.sha256', digest + '\n');
  return digest;
}
function fallback(file: string, entries: unknown[]) {
  writeFileSync(file, gzipSync(JSON.stringify({ format: 'memphis-backup-v1', entries })));
  checksum(file);
}
function member(path: string, value: string) {
  return { kind: 'file', path, contentBase64: Buffer.from(value).toString('base64') };
}

it('restores committed WAL rows for same-name SQLite files and the case index, and excludes grants and secret variants', async () => {
  const { root, source, marker } = setup();
  mkdirSync(join(source, 'data'));
  mkdirSync(join(source, 'state'));
  mkdirSync(join(source, 'embed'));
  const index = JSON.stringify({
    version: 1,
    dim: 2,
    docs: [{ id: 'one', text: 'memory', vector: [0, 1] }],
  });
  writeFileSync(join(source, 'embed/index-v1.json'), index);
  const privateValue = 'synthetic-omitted-secret';
  for (const file of [
    'state/tier3-sessions.json',
    'operator.json.bak',
    '.tier2-passphrase',
    '.github-pat',
    'vault-state.json.bak',
    'vault-entries.json',
  ]) {
    writeFileSync(join(source, file), privateValue);
  }
  const dotenv = join(root, '.env');
  vi.stubEnv('MEMPHIS_ENV_FILE', dotenv);
  writeFileSync(
    dotenv,
    [
      '# ' + privateValue,
      'export MINIMAX_API_KEY="' + privateValue + '\n' + privateValue + '"',
      'OTHER_PASSWORD=' + privateValue,
      'MINIMAX_BASE_URL=https://x.invalid/?key=' + privateValue,
      'DEFAULT_PROVIDER=minimax',
    ].join('\n'),
  );
  const paths = [
    'case-index.sqlite',
    'memphis.db',
    'data/memphis.db',
    'state/provider-probe-quota.sqlite',
  ];
  const writers = paths.map((name) => new Database(join(source, name)));
  try {
    writers.forEach((db, i) => {
      db.pragma('journal_mode = WAL');
      db.pragma('wal_autocheckpoint = 0');
      db.exec('CREATE TABLE memory (id INTEGER)');
      db.pragma('wal_checkpoint(TRUNCATE)');
      db.prepare('INSERT INTO memory VALUES (?)').run(i);
      expect(statSync(join(source, paths[i] + '-wal')).size).toBeGreaterThan(0);
    });
    const archive = await createBackup({ memphisRoot: source, showProgress: false });
    const manifest = JSON.parse(readFileSync(archive.backupPath + '.manifest.json', 'utf8'));
    expect(manifest.capabilities).toEqual([
      'restore-chains',
      'restore-sqlite-snapshots',
      'restore-case-index',
      'restore-embeddings',
      'restore-redacted-config',
    ]);
    const contents = join(root, 'contents');
    mkdirSync(contents);
    const files = readRecoveryArchive(archive.backupPath, archive.checksum.slice(7), contents);
    for (const { path } of files)
      expect(readFileSync(join(contents, path)).includes(privateValue)).toBe(false);
    expect(files.some((f) => /-wal$|-shm$/.test(f.path))).toBe(false);
    expect(await drillBackup(archive.backupPath)).toMatchObject({
      blocksChecked: 1,
      databasesChecked: 4,
      indexesChecked: 1,
      identityChecked: false,
    });
    writers.forEach((db) => db.exec('INSERT INTO memory VALUES (99)'));
    const isolated = await restoreBackup({
      file: archive.backupPath,
      into: join(root, 'recovered'),
      showProgress: false,
    });
    expect(readFileSync(marker, 'utf8')).toBe('original');
    for (const [i, name] of paths.entries()) {
      const restored = new Database(join(isolated.restoredPath, name), { readonly: true });
      try {
        expect(restored.prepare('SELECT * FROM memory').all()).toEqual([{ id: i }]);
      } finally {
        restored.close();
      }
    }
    expect(readFileSync(join(isolated.restoredPath, 'embed/index-v1.json'), 'utf8')).toBe(index);
    expect(existsSync(join(isolated.restoredPath, '.memphis-recovery-manifest.json'))).toBe(false);
    expect(writers[0].prepare('SELECT count(*) FROM memory').pluck().get()).toBe(2);
  } finally {
    writers.forEach((db) => db.close());
    vi.unstubAllEnvs();
  }
});

it.each([
  '../escape',
  '/absolute',
  'C:\\escape',
  'a/../escape',
  'a//escape',
  'backups/copied',
  'vault-entries.json',
  'state/tier3-sessions.json',
  'config/operator.json',
])('rejects unsafe member %s in verify, drill and restore', async (path) => {
  const { root, target, marker } = setup();
  const file = join(root, 'unsafe.tar.gz');
  fallback(file, [member(path, 'data')]);
  expect((await verifyBackup({ file, memphisRoot: target })).valid).toBe(false);
  await expect(drillBackup(file)).rejects.toThrow();
  await expect(restoreBackup({ file, into: join(root, 'recovered') })).rejects.toThrow();
  expect(readFileSync(marker, 'utf8')).toBe('original');
});

it('refuses real tar traversal, symlinks, hardlinks and fallback aliases before swapping data', async () => {
  const { root, source, marker } = setup();
  const file = join(root, 'unsafe.tar.gz');
  const invalid = async () => {
    checksum(file);
    await expect(drillBackup(file)).rejects.toThrow();
    await expect(restoreBackup({ file, into: join(root, 'recovered') })).rejects.toThrow();
    expect(readFileSync(marker, 'utf8')).toBe('original');
  };
  writeFileSync(join(source, 'first'), 'content');
  linkSync(join(source, 'first'), join(source, 'alias'));
  symlinkSync(marker, join(source, 'link'));
  for (const names of [['link'], ['first', 'alias']]) {
    execFileSync('tar', ['-czf', file, '-C', source, ...names]);
    await invalid();
  }
  if (process.platform === 'linux') {
    execFileSync('tar', ['-czf', file, '--transform=s|^first|../escape|', '-C', source, 'first']);
    await invalid();
  }
  fallback(file, [member('one', 'first'), member('./one', 'second')]);
  await invalid();
});

it('rejects a database placement that would write outside staging even with a recomputed checksum', async () => {
  const { root, marker } = setup();
  const file = join(root, 'placement.tar.gz');
  for (const name of ['../sentinel', '.memphis-db-snapshot-runtime-memphis.db']) {
    fallback(file, [
      member(
        '.memphis-db-placement.json',
        JSON.stringify({
          format: 'memphis-db-placement-v2',
          placements: { [name]: { role: 'runtime', path: marker } },
        }),
      ),
      member('.memphis-db-snapshot-runtime-memphis.db', 'text'),
    ]);
    await expect(drillBackup(file)).rejects.toThrow();
    await expect(restoreBackup({ file, into: join(root, 'recovered') })).rejects.toThrow();
    expect(readFileSync(marker, 'utf8')).toBe('original');
  }
});

it('refuses an existing destination before changing either filesystem or external database', async () => {
  const { root, source, target, marker } = setup();
  const database = join(root, 'memphis.db');
  const db = new Database(database);
  db.exec('CREATE TABLE sample (n INTEGER); INSERT INTO sample VALUES (1)');
  db.close();
  const { backupPath } = await createBackup({
    memphisRoot: source,
    databasePath: database,
    showProgress: false,
  });
  const changed = new Database(database);
  changed.exec('INSERT INTO sample VALUES (2)');
  changed.close();
  const original = readFileSync(database);
  mkdirSync(join(target, 'backups/restore.log'), { recursive: true });
  vi.stubEnv('DATABASE_URL', 'file:' + database);
  try {
    await expect(restoreBackup({ file: backupPath, into: target })).rejects.toThrow(
      'already exists',
    );
    expect(readFileSync(marker, 'utf8')).toBe('original');
    expect(readFileSync(database)).toEqual(original);
    expect(existsSync(join(target, 'chains'))).toBe(false);
  } finally {
    vi.unstubAllEnvs();
  }
});

it('rejects tampered bytes, inventory, watermark and DID even after regenerating the outer checksum', async () => {
  const { root, source, marker } = setup();
  const publicKeyHex = 'a'.repeat(64);
  writeFileSync(
    join(source, 'did.json'),
    JSON.stringify({
      schemaVersion: 1,
      algorithm: 'ed25519',
      publicKeyHex,
      did: 'did:key:ed25519:' + publicKeyHex,
    }),
  );
  const { backupPath } = await createBackup({ memphisRoot: source, showProgress: false });
  const bytes = readFileSync(backupPath);
  const scratch = join(root, 'scratch');
  mkdirSync(scratch);
  const entries = readRecoveryArchive(backupPath, checksum(backupPath), scratch);
  const path = join(scratch, '.memphis-recovery-manifest.json');
  const original = JSON.parse(readFileSync(path, 'utf8'));
  const damage = async () => {
    await expect(drillBackup(backupPath)).rejects.toThrow();
    await expect(
      restoreBackup({ file: backupPath, into: join(root, 'recovered') }),
    ).rejects.toThrow();
    expect(readFileSync(marker, 'utf8')).toBe('original');
  };
  writeFileSync(backupPath, bytes.subarray(0, bytes.length - 1));
  await damage();
  for (const edit of [
    (m: typeof original) => {
      m.files.pop();
    },
    (m: typeof original) => {
      m.capabilities.push('restore-vault-secret-material');
    },
    (m: typeof original) => {
      m.watermark.chains[0].blocks++;
    },
    (m: typeof original) => {
      m.identity.publicKeyHex = 'b'.repeat(64);
      m.identity.did = 'did:key:ed25519:' + m.identity.publicKeyHex;
    },
    () => {
      writeFileSync(join(scratch, 'chains/journal/000001.json'), '{}');
    },
  ]) {
    const manifest = structuredClone(original);
    edit(manifest);
    writeFileSync(path, JSON.stringify(manifest));
    fallback(
      backupPath,
      entries.map(({ path }) => member(path, readFileSync(join(scratch, path), 'utf8'))),
    );
    await damage();
  }
});

it('runner checks real hashes and index format, respects builtin cadence and retains paired and operator copies', async () => {
  const { source, block, runner } = setup();
  const backups = join(source, 'backups');
  const chain = join(source, 'chains/journal/000001.json');
  mkdirSync(backups);
  const keep = [
    'scheduled-2025-01-02-02-00.tar.gz',
    'scheduled-manual-2025-01-01-00-00.tar.gz',
    'scheduled-operator.tar.gz',
  ];
  for (const name of keep) writeFileSync(join(backups, name), 'untouched');
  writeFileSync(join(backups, keep[0] + '.recovery-set.json'), '{}');
  mkdirSync(join(backups, 'scheduled-operator-copy'));
  writeFileSync(chain, JSON.stringify({ ...block, hash: 'f'.repeat(64) }));
  const failed = runner(['--keep', '1']);
  expect(failed.status).toBe(1);
  expect(JSON.parse(failed.stdout).published).toBe(false);
  await expect(createBackup({ memphisRoot: source })).rejects.toThrow('Chain hash mismatch');
  writeFileSync(chain, JSON.stringify(block));
  mkdirSync(join(source, 'embed'));
  const index = join(source, 'embed/index-v1.json');
  writeFileSync(index, '{"dim":2,"version":1,"docs":[{"id":"a","text":"x","vector":[1]}]}');
  expect(runner().status).toBe(1);
  expect(
    readdirSync(backups)
      .filter((f) => f.endsWith('.tar.gz'))
      .sort(),
  ).toEqual([...keep].sort());
  writeFileSync(index, '{"dim":2,"version":1,"docs":[]}');
  const result = runner(['--keep', '1']);
  expect(result.status, result.stdout + result.stderr).toBe(0);
  const report = JSON.parse(result.stdout);
  expect(await drillBackup(report.path)).toMatchObject({ blocksChecked: 1, indexesChecked: 1 });
  expect(
    JSON.parse(readFileSync(report.path + '.verification.json', 'utf8')).counts.chainsChecked,
  ).toBe(1);
  for (const name of keep) expect(readFileSync(join(backups, name), 'utf8')).toBe('untouched');
  expect(statSync(join(backups, 'scheduled-operator-copy')).isDirectory()).toBe(true);
  mkdirSync(join(source, 'config/scheduler'), { recursive: true });
  writeFileSync(
    join(source, 'config/scheduler/tasks.json'),
    JSON.stringify([{ enabled: true, command: { type: 'builtin', job: 'scheduled-backup' } }]),
  );
  expect(JSON.parse(runner().stdout)).toMatchObject({
    published: false,
    skipped: true,
    reason: 'builtin-scheduler-authority',
  });
  expect(runner(['--tag', '../escape']).status).toBe(2);
});

it('blocks scoped network APIs across awaits before DNS or socket work', async () => {
  const load = createRequire(import.meta.url);
  await withNetworkEgressDisabled(async () => {
    await Promise.resolve();
    expect(isNetworkEgressDisabledInContext()).toBe(true);
    for (const operation of [
      () => load('node:net').connect(),
      () => load('node:dgram').Socket.prototype.send(),
      () => load('node:dns').promises.lookup(),
      () => load('node:https').request(),
      () => globalThis.fetch(''),
    ])
      expect(operation).toThrow('Network egress disabled');
  });
  expect(isNetworkEgressDisabledInContext()).toBe(false);
});
