import * as crypto from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import Database from 'better-sqlite3';
import { expect, it, vi } from 'vitest';

import { verificationSidecarPath } from '../../src/infra/backup/sidecars.js';
import {
  __resetScheduledBackupForTests,
  getScheduledBackupState,
} from '../../src/infra/runtime/scheduled-backup.js';
import { executeBuiltinSchedulerJob } from '../../src/infra/runtime/scheduler-builtins.js';
import { hashBlock } from '../../src/infra/storage/chain-adapter.js';

it('publishes and verifies one scheduled archive for a WAL and a journal across cron replay', async () => {
  const root = mkdtempSync(join(tmpdir(), 'memphis-scheduled-drill-'));
  const scheduledFor = '2026-12-22T01:00:00.000Z';
  vi.stubEnv('MEMPHIS_DATA_DIR', root);
  vi.stubEnv('MEMPHIS_ENV_FILE', join(root, '.fixture-env'));
  const journal = join(root, 'chains', 'journal');
  mkdirSync(journal, { recursive: true });
  const block = {
    index: 0,
    chain: 'journal',
    timestamp: scheduledFor,
    prev_hash: '0'.repeat(64),
    data: { type: 'journal', content: 'scheduled recovery fixture' },
  };
  writeFileSync(
    join(journal, '000000.json'),
    JSON.stringify({ ...block, hash: hashBlock(block, crypto) }),
  );
  const db = new Database(join(root, 'memphis.db'));
  try {
    db.pragma('journal_mode = WAL');
    db.pragma('wal_autocheckpoint = 0');
    db.exec("CREATE TABLE memory (content TEXT); INSERT INTO memory VALUES ('fixture row')");
    const run = () => executeBuiltinSchedulerJob('scheduled-backup', process.env, { scheduledFor });
    expect(await run()).toMatchObject({ success: true });
    __resetScheduledBackupForTests();
    expect(await run()).toMatchObject({ success: true });
    const files = readdirSync(join(root, 'backups')).filter((file) => file.endsWith('.tar.gz'));
    expect(files).toHaveLength(1);
    const archive = join(root, 'backups', files[0]);
    const verified = JSON.parse(readFileSync(verificationSidecarPath(archive), 'utf8'));
    expect(verified).toMatchObject({
      ok: true,
      counts: { chainsChecked: 1, blocksChecked: 1, databasesChecked: 1 },
      credentialRecovery: 'not-included',
    });
    expect(getScheduledBackupState().state).toMatchObject({
      totalSuccess: 1,
      totalDrills: 1,
      lastSuccessFile: files[0],
      lastScheduledFor: scheduledFor,
      lastScheduledStatus: 'success',
      lastCoverage: {
        ...verified.counts,
        sqliteTablesChecked: 1,
        credentialRecovery: 'not-included',
      },
    });
    expect(db.prepare('SELECT * FROM memory').get()).toEqual({ content: 'fixture row' });
  } finally {
    db.close();
    __resetScheduledBackupForTests();
    vi.unstubAllEnvs();
  }
});
