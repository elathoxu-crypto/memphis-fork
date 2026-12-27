import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
  readdirSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createBackup, restoreBackup } from '../../src/infra/cli/commands/backup.js';
import { resetInstallRootMemoForTests } from '../../src/infra/runtime/install-root.js';
import { writeBackupChain } from '../helpers/backup-chain.js';

interface DrillEnv {
  memphisRoot: string;
  backupRoot: string;
}

function setupDrillEnv(): DrillEnv {
  const memphisRoot = mkdtempSync(join(tmpdir(), 'memphis-backup-drill-'));
  const backupRoot = join(memphisRoot, 'backups');
  mkdirSync(join(memphisRoot, 'chains', 'journal'), { recursive: true });
  mkdirSync(join(memphisRoot, 'vault'), { recursive: true });
  writeBackupChain(memphisRoot);
  writeFileSync(
    join(memphisRoot, 'vault', 'state.json'),
    JSON.stringify({ encryptedMasterKey: 'opaque-blob', salt: 'aaaa' }),
    'utf8',
  );
  writeFileSync(
    join(memphisRoot, '.env'),
    'MEMPHIS_VAULT_PEPPER=originalPepper123456\nGEN_MAX_TOKENS=1024\n',
    'utf8',
  );
  // The pepper-restore path now anchors on `resolveInstallRoot()` (PR #294),
  // which validates that the candidate dir has a `package.json` with name
  // `@memphis-chains/memphis`. Drop a marker package.json into memphisRoot
  // so the test's tmpdir is a valid install root, then point the resolver
  // at it via MEMPHIS_RUNTIME_ROOT.
  writeFileSync(
    join(memphisRoot, 'package.json'),
    JSON.stringify({ name: '@memphis-chains/memphis', version: '0.0.0-test' }),
    'utf8',
  );
  mkdirSync(backupRoot, { recursive: true });
  return { memphisRoot, backupRoot };
}

function tearDown(env: DrillEnv): void {
  rmSync(env.memphisRoot, { recursive: true, force: true });
}

describe('backup → wipe → restore round trip', () => {
  let env: DrillEnv;

  let savedRuntimeRoot: string | undefined;

  beforeEach(() => {
    env = setupDrillEnv();
    vi.stubEnv('MEMPHIS_ENV_FILE', join(env.memphisRoot, '.env'));
    savedRuntimeRoot = process.env.MEMPHIS_RUNTIME_ROOT;
    process.env.MEMPHIS_RUNTIME_ROOT = env.memphisRoot;
    resetInstallRootMemoForTests();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    if (savedRuntimeRoot === undefined) delete process.env.MEMPHIS_RUNTIME_ROOT;
    else process.env.MEMPHIS_RUNTIME_ROOT = savedRuntimeRoot;
    resetInstallRootMemoForTests();
    tearDown(env);
  });

  it('restores verified blocks without importing vault material or replacing the destination dotenv', async () => {
    const created = await createBackup({
      memphisRoot: env.memphisRoot,
      backupRoot: env.backupRoot,
      tag: 'drill',
      showProgress: false,
    });
    expect(existsSync(created.backupPath)).toBe(true);

    const journalDir = join(env.memphisRoot, 'chains', 'journal');
    const vaultPath = join(env.memphisRoot, 'vault', 'state.json');
    rmSync(journalDir, { recursive: true, force: true });
    rmSync(vaultPath, { force: true });
    expect(existsSync(journalDir)).toBe(false);
    expect(existsSync(vaultPath)).toBe(false);

    const restored = await restoreBackup({
      file: created.file,
      into: join(env.memphisRoot, 'isolated-recovery'),
      backupRoot: env.backupRoot,
      confirm: true,
      showProgress: false,
    });
    expect(restored.ok).toBe(true);

    const restoredBlock = JSON.parse(
      readFileSync(join(restored.restoredPath, 'chains/journal/000001.json'), 'utf8'),
    ) as {
      index: number;
      data: { content: string };
    };
    expect(restoredBlock.index).toBe(1);
    expect(restoredBlock.data.content).toBe('genesis');

    expect(existsSync(vaultPath)).toBe(false);

    const envText = readFileSync(join(env.memphisRoot, '.env'), 'utf8');
    expect(envText).toContain('originalPepper123456');
    expect(envText).toContain('GEN_MAX_TOKENS=1024');
  });

  it('does not need a pre-restore backup because no live data is swapped', async () => {
    const created = await createBackup({
      memphisRoot: env.memphisRoot,
      backupRoot: env.backupRoot,
      tag: 'drill-pre',
      showProgress: false,
    });
    const restored = await restoreBackup({
      file: created.file,
      into: join(env.memphisRoot, 'isolated-recovery'),
      backupRoot: env.backupRoot,
      confirm: true,
      showProgress: false,
    });
    expect(restored.preRestoreBackup).toBeNull();
    const archives = readdirSync(env.backupRoot).filter((f) => f.endsWith('.tar.gz'));
    expect(archives.some((f) => f.startsWith('pre-restore-'))).toBe(false);
  });
});

describe('--pepper-restore for cross-host vault recovery', () => {
  let env: DrillEnv;

  let savedRuntimeRoot: string | undefined;

  beforeEach(() => {
    env = setupDrillEnv();
    vi.stubEnv('MEMPHIS_ENV_FILE', join(env.memphisRoot, '.env'));
    savedRuntimeRoot = process.env.MEMPHIS_RUNTIME_ROOT;
    process.env.MEMPHIS_RUNTIME_ROOT = env.memphisRoot;
    resetInstallRootMemoForTests();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    if (savedRuntimeRoot === undefined) delete process.env.MEMPHIS_RUNTIME_ROOT;
    else process.env.MEMPHIS_RUNTIME_ROOT = savedRuntimeRoot;
    resetInstallRootMemoForTests();
    tearDown(env);
  });

  it('refuses changing MEMPHIS_VAULT_PEPPER in ordinary recovery', async () => {
    const created = await createBackup({
      memphisRoot: env.memphisRoot,
      backupRoot: env.backupRoot,
      tag: 'cross-host',
      showProgress: false,
    });

    writeFileSync(
      join(env.memphisRoot, '.env'),
      'MEMPHIS_VAULT_PEPPER=destinationPepperABC\n',
      'utf8',
    );

    await expect(
      restoreBackup({
        file: created.file,
        into: join(env.memphisRoot, 'isolated-recovery'),
        backupRoot: env.backupRoot,
        confirm: true,
        showProgress: false,
        pepperRestore: 'sourceHostPepperXYZ123',
      }),
    ).rejects.toThrow(/--pepper-restore is unsupported/);

    const envText = readFileSync(join(env.memphisRoot, '.env'), 'utf8');
    expect(envText).not.toContain('MEMPHIS_VAULT_PEPPER=sourceHostPepperXYZ123');
    expect(envText).toContain('destinationPepperABC');
    expect(envText).not.toContain('originalPepper123456');
  });

  it('rejects pepper values shorter than 12 characters', async () => {
    const created = await createBackup({
      memphisRoot: env.memphisRoot,
      backupRoot: env.backupRoot,
      tag: 'short-pepper',
      showProgress: false,
    });

    await expect(
      restoreBackup({
        file: created.file,
        memphisRoot: env.memphisRoot,
        backupRoot: env.backupRoot,
        confirm: true,
        showProgress: false,
        pepperRestore: 'short',
      }),
    ).rejects.toThrow(/--pepper-restore is unsupported/);
  });

  it('does not recreate source secrets when --pepper-restore is omitted', async () => {
    const created = await createBackup({
      memphisRoot: env.memphisRoot,
      backupRoot: env.backupRoot,
      tag: 'no-pepper-flag',
      showProgress: false,
    });

    writeFileSync(
      join(env.memphisRoot, '.env'),
      'MEMPHIS_VAULT_PEPPER=destinationPepperABC\n',
      'utf8',
    );

    const restored = await restoreBackup({
      file: created.file,
      into: join(env.memphisRoot, 'isolated-recovery'),
      backupRoot: env.backupRoot,
      confirm: true,
      showProgress: false,
    });

    const envText = readFileSync(join(env.memphisRoot, '.env'), 'utf8');
    expect(envText).not.toContain('originalPepper123456');
    expect(envText).toContain('destinationPepperABC');
    expect(envText).not.toContain('GEN_MAX_TOKENS=1024');
    expect(readFileSync(join(restored.restoredPath, '.env-redacted'), 'utf8')).toContain(
      'GEN_MAX_TOKENS=1024',
    );
  });
});
