import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it, vi } from 'vitest';

import { runCli, runCliResult } from '../helpers/cli.js';

vi.mock('../../src/infra/auth/operator-gate.js', () => ({
  isOperatorConfigured: vi.fn(() => true),
  isSessionAuthorized: vi.fn(() => true),
  authorizeSession: vi.fn(),
  validateOperatorPassphrase: vi.fn(() => true),
  isGatedOperation: vi.fn(() => false),
  requireOperatorAuth: vi.fn(async () => true),
}));

describe('CLI backup', () => {
  it('creates, lists, restores and cleans backups', async () => {
    const homeDir = mkdtempSync(join(tmpdir(), 'memphis-cli-backup-test-'));
    const memphisDir = join(homeDir, '.memphis');
    const chainsDir = join(memphisDir, 'chains');
    const embeddingsDir = join(memphisDir, 'embeddings');
    const vaultDir = join(memphisDir, 'vault');
    const configDir = join(memphisDir, 'config');

    mkdirSync(chainsDir, { recursive: true });
    mkdirSync(embeddingsDir, { recursive: true });
    mkdirSync(vaultDir, { recursive: true });
    mkdirSync(configDir, { recursive: true });

    writeFileSync(join(chainsDir, 'chain.txt'), 'v1', 'utf8');
    writeFileSync(join(embeddingsDir, 'index.json'), '{"ok":true}', 'utf8');
    writeFileSync(join(vaultDir, 'vault.json'), '{"secret":"x"}', 'utf8');
    writeFileSync(join(configDir, 'app.json'), '{"env":"test"}', 'utf8');

    const env = { HOME: homeDir };

    const createOut = JSON.parse(await runCli(['backup', '--json'], { env }));
    expect(createOut.ok).toBe(true);
    expect(createOut.mode).toBe('create');
    expect(createOut.id).toContain('backup-');

    const listOut = JSON.parse(await runCli(['backup', '--list', '--json'], { env }));
    expect(listOut.backups.length).toBeGreaterThanOrEqual(1);

    writeFileSync(join(chainsDir, 'chain.txt'), 'modified', 'utf8');

    const refused = await runCliResult(['backup', '--restore', createOut.id, '--yes', '--json'], {
      env,
    });
    expect(refused.status).not.toBe(0);
    expect(readFileSync(join(chainsDir, 'chain.txt'), 'utf8')).toBe('modified');

    const recovery = join(homeDir, 'isolated-recovery');
    const restored = JSON.parse(
      await runCli(['backup', 'restore', createOut.id, '--into', recovery, '--yes', '--json'], {
        env,
      }),
    );
    expect(restored).toMatchObject({
      ok: true,
      isolated: true,
      restoredPath: join(recovery, 'data'),
      preRestoreBackup: null,
    });
    expect(readFileSync(join(restored.restoredPath, 'chains', 'chain.txt'), 'utf8')).toBe('v1');
    expect(readFileSync(join(chainsDir, 'chain.txt'), 'utf8')).toBe('modified');

    for (let index = 0; index < 3; index += 1) {
      await runCli(['backup', '--json'], { env });
    }

    const cleanOut = JSON.parse(
      await runCli(['backup', '--clean', '--keep', '2', '--json'], { env }),
    );
    expect(cleanOut.ok).toBe(true);

    const listedAfterClean = JSON.parse(await runCli(['backup', '--list', '--json'], { env }));
    expect(listedAfterClean.backups.length).toBeLessThanOrEqual(2);
  }, 30000);
});
