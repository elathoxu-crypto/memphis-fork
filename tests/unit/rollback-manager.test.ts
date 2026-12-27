import {
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';

import { RollbackManager } from '../../src/backup/rollback.js';
import { writeBackupChain } from '../helpers/backup-chain.js';

describe('RollbackManager', () => {
  it('snapshots a valid data layout but refuses destructive rollback until transactional restore exists', async () => {
    const root = mkdtempSync(join(tmpdir(), 'mv4-rollback-'));

    mkdirSync(join(root, 'config'), { recursive: true });
    mkdirSync(join(root, 'chains', 'journal'), { recursive: true });
    mkdirSync(join(root, 'vault'), { recursive: true });
    mkdirSync(join(root, 'embeddings'), { recursive: true });
    mkdirSync(join(root, 'sessions'), { recursive: true });

    writeFileSync(join(root, 'config', 'agent-profile.json'), '{"agent":"memphis"}', 'utf8');
    writeBackupChain(root);
    writeFileSync(join(root, 'vault', 'entry.json'), '{"ciphertext":"vault-v1"}', 'utf8');
    writeFileSync(join(root, 'embeddings', 'index.json'), '{"dimension":32}', 'utf8');
    writeFileSync(join(root, 'sessions', 'current.json'), '{"messages":1}', 'utf8');
    const original = new Database(join(root, 'case-index.sqlite'));
    original.exec("CREATE TABLE sample (body TEXT); INSERT INTO sample VALUES ('case-index-v1')");
    original.close();

    const manager = new RollbackManager(root);
    const snapshotId = await manager.createSnapshot('pre-change');

    const snapshots = await manager.listSnapshots();
    expect(snapshots[0]?.id).toBe(snapshotId);

    const snapshotDir = join(root, 'backups', 'snapshots');
    expect(
      readdirSync(snapshotDir).some(
        (entry) => entry.startsWith(`${snapshotId}-`) && entry.endsWith('.tar.gz'),
      ),
    ).toBe(true);

    writeFileSync(join(root, 'config', 'agent-profile.json'), '{"agent":"mutated"}', 'utf8');
    writeFileSync(
      join(root, 'chains', 'journal', '000001.json'),
      '{"index":1,"hash":"mutated"}',
      'utf8',
    );
    writeFileSync(join(root, 'vault', 'entry.json'), '{"ciphertext":"vault-v2"}', 'utf8');
    writeFileSync(join(root, 'embeddings', 'index.json'), '{"dimension":64}', 'utf8');
    writeFileSync(join(root, 'sessions', 'current.json'), '{"messages":99}', 'utf8');
    const changed = new Database(join(root, 'case-index.sqlite'));
    changed.exec("UPDATE sample SET body='case-index-v2'");
    changed.close();
    const dbBefore = readFileSync(join(root, 'case-index.sqlite'));

    const restored = await manager.rollback(snapshotId);
    expect(restored.success).toBe(false);
    expect(restored.error).toContain('In-place restore is disabled');

    expect(readFileSync(join(root, 'config', 'agent-profile.json'), 'utf8')).toContain('mutated');
    expect(readFileSync(join(root, 'chains', 'journal', '000001.json'), 'utf8')).toContain(
      '"mutated"',
    );
    expect(readFileSync(join(root, 'vault', 'entry.json'), 'utf8')).toContain('vault-v2');
    expect(readFileSync(join(root, 'embeddings', 'index.json'), 'utf8')).toContain('64');
    expect(readFileSync(join(root, 'sessions', 'current.json'), 'utf8')).toContain('"messages":99');
    expect(readFileSync(join(root, 'case-index.sqlite'))).toEqual(dbBefore);
    expect(existsSync(join(snapshotDir, `${snapshotId}.json`))).toBe(true);
  });
});
