import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { gzipSync } from 'node:zlib';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { readRecoveryArchive } from '../../scripts/recovery-archive.mjs';
import { verifyVerificationRecordAuthentication } from '../../scripts/recovery-auth.mjs';
import { acquireRecoveryLock, RECOVERY_LOCK_FILENAME } from '../../scripts/recovery-lock.mjs';
import {
  STANDARD_ARCHIVE_FORMAT,
  parseStandardRecoveryManifest,
} from '../../src/infra/backup/recovery-format.js';
import {
  selectProtectedBackupFiles,
  verificationFailureSidecarPath,
  writeVerificationSidecar,
  type BackupVerificationSidecar,
} from '../../src/infra/backup/sidecars.js';
import {
  cleanBackups,
  createBackup,
  drillBackup,
  restoreBackup,
} from '../../src/infra/cli/commands/backup.js';
import { writeBackupChain } from '../helpers/backup-chain.js';

const PEPPER = 'synthetic-review-regression-pepper';
const roots: string[] = [];
afterEach(() => {
  vi.unstubAllEnvs();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function workspace() {
  const root = mkdtempSync(join(tmpdir(), 'memphis-s4-review-'));
  roots.push(root);
  const source = join(root, 'source');
  const backups = join(source, 'backups');
  writeBackupChain(source);
  mkdirSync(join(source, 'embed'), { recursive: true });
  writeFileSync(
    join(source, 'embed', 'index-v1.json'),
    JSON.stringify({ version: 1, dim: 2, docs: [] }),
  );
  mkdirSync(backups, { recursive: true });
  return { root, source, backups };
}

function sha256File(path: string): string {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

function record(file: string, digest: string, verifiedAt: string): BackupVerificationSidecar {
  return {
    schemaVersion: 1,
    kind: 'backup-verification',
    archive: file,
    archiveSha256: digest,
    verifiedAt,
    ok: true,
    format: STANDARD_ARCHIVE_FORMAT,
    manifestVerified: true,
    isolated: true,
    networkEgress: 'disabled',
    counts: { chainsChecked: 1, blocksChecked: 1, databasesChecked: 1, indexesChecked: 1 },
    identityChecked: true,
    credentialRecovery: 'not-included',
    credentialPackage: null,
  };
}

function archive(backups: string, file: string, at: string) {
  const path = join(backups, file);
  writeFileSync(path, file);
  const digest = sha256File(path);
  writeFileSync(`${path}.sha256`, `${digest}  ${file}\n`);
  const time = new Date(at);
  utimesSync(path, time, time);
  return { file, path, digest, timestamp: at };
}

describe('S4 review regressions — lock and retention', () => {
  it('fails closed on an existing lock without auto-reclaim and never removes a replaced lock', async () => {
    const env = workspace();
    const stale = join(env.backups, RECOVERY_LOCK_FILENAME);
    const staleBytes = JSON.stringify({ schemaVersion: 1, pid: 999999, token: 'a'.repeat(32) });
    writeFileSync(stale, staleBytes);
    await expect(acquireRecoveryLock(env.backups, { timeoutMs: 40, pollMs: 5 })).rejects.toThrow(
      /manual offline lock recovery/,
    );
    expect(readFileSync(stale, 'utf8')).toBe(staleBytes);

    rmSync(stale);
    const first = await acquireRecoveryLock(env.backups, { timeoutMs: 100 });
    const firstStat = readFileSync(stale, 'utf8');
    expect(firstStat).toContain('"schemaVersion":1');
    // Another owner replaces the lock path; the old handle must not unlink it.
    rmSync(stale);
    const second = await acquireRecoveryLock(env.backups, { timeoutMs: 100 });
    first.release();
    expect(existsSync(stale)).toBe(true);
    second.release();
    expect(existsSync(stale)).toBe(false);
  });

  it('a symlinked lock path is rejected', async () => {
    const env = workspace();
    const decoy = join(env.root, 'decoy');
    writeFileSync(decoy, 'decoy');
    symlinkSync(decoy, join(env.backups, RECOVERY_LOCK_FILENAME));
    await expect(acquireRecoveryLock(env.backups, { timeoutMs: 40 })).rejects.toThrow(
      /Unsafe backup lock path/,
    );
    expect(readFileSync(decoy, 'utf8')).toBe('decoy');
  });

  it('corrupt authenticated evidence cannot suppress an older verified legacy archive under keep 0', async () => {
    const env = workspace();
    vi.stubEnv('MEMPHIS_VAULT_PEPPER', PEPPER);
    const legacy = archive(
      env.backups,
      'scheduled-2026-10-01-02-00.tar.gz',
      '2026-10-01T02:00:00.000Z',
    );
    writeVerificationSidecar(
      legacy.path,
      record(legacy.file, legacy.digest, '2026-10-01T02:00:00.000Z'),
    );
    const corrupt = archive(
      env.backups,
      'scheduled-2026-10-02-02-00.tar.gz',
      '2026-10-02T02:00:00.000Z',
    );
    writeVerificationSidecar(
      corrupt.path,
      record(corrupt.file, corrupt.digest, '2026-10-02T02:00:00.000Z'),
      { pepper: PEPPER },
    );
    // Valid MAC over evidence whose archive bytes no longer match the digest.
    writeFileSync(corrupt.path, 'corrupted after verification');
    const selected = selectProtectedBackupFiles(
      [legacy, corrupt].map(({ file, path, timestamp }) => ({ file, path, timestamp })),
      { pepper: PEPPER },
    );
    expect(selected.reasons[corrupt.file]).toBe('checksum-mismatch');
    expect(selected.reasons[legacy.file]).toBe('last-legacy-verified-archive');
    const cleaned = await cleanBackups({ backupRoot: env.backups, tag: 'scheduled', keep: 0 });
    expect(cleaned.removed).toEqual([]);
    expect(existsSync(legacy.path)).toBe(true);
    expect(existsSync(corrupt.path)).toBe(true);
  });
});

describe('S4 review regressions — evidence normalization, failure evidence, compatibility', () => {
  it('MAC matches persisted JSON when optional properties are undefined', () => {
    const env = workspace();
    const target = join(env.backups, 'scheduled-2026-10-01-02-00.tar.gz');
    writeFileSync(target, 'x');
    const digest = sha256File(target);
    const written = writeVerificationSidecar(
      target,
      {
        ...record('scheduled-2026-10-01-02-00.tar.gz', digest, '2026-10-01T02:00:00.000Z'),
        legacyTier2ReenrollmentRequired: undefined,
        watermark: undefined,
      },
      { pepper: PEPPER },
    );
    const persisted = JSON.parse(readFileSync(`${target}.verification.json`, 'utf8'));
    expect(persisted).not.toHaveProperty('legacyTier2ReenrollmentRequired');
    expect(persisted).not.toHaveProperty('watermark');
    expect(written.authentication?.tag).toBe(persisted.authentication.tag);
    expect(verifyVerificationRecordAuthentication(persisted, PEPPER)).toBe(true);
  });

  it('failure evidence is separate and never overwrites preserved verified evidence', async () => {
    const env = workspace();
    const created = await createBackup({
      memphisRoot: env.source,
      backupRoot: env.backups,
      showProgress: false,
    });
    const good = readFileSync(`${created.backupPath}.verification.json`, 'utf8');
    writeFileSync(created.backupPath, 'corrupted');
    await expect(drillBackup(created.backupPath, { recordVerification: true })).rejects.toThrow();
    expect(readFileSync(`${created.backupPath}.verification.json`, 'utf8')).toBe(good);
    const failure = JSON.parse(
      readFileSync(verificationFailureSidecarPath(created.backupPath), 'utf8'),
    );
    expect(failure).toMatchObject({ ok: false, archive: created.file });
    // The corrupted archive now has preserved good evidence plus separate
    // failure evidence; retention protects it as checksum-mismatch instead of
    // deleting ambiguous media.
    const cleaned = await cleanBackups({ backupRoot: env.backups, keep: 0 });
    expect(cleaned.removed).toEqual([]);
    expect(cleaned.protected).toContain(created.file);
    expect(existsSync(verificationFailureSidecarPath(created.backupPath))).toBe(true);
    expect(readFileSync(`${created.backupPath}.verification.json`, 'utf8')).toBe(good);
  });

  it('accepts historical v1/v2-soul manifests without blocksDigest as read-only weaker evidence and rejects modern missing digest', async () => {
    const env = workspace();
    const created = await createBackup({
      memphisRoot: env.source,
      backupRoot: env.backups,
      showProgress: false,
    });
    const scratch = join(env.root, 'scratch');
    mkdirSync(scratch);
    const files = readRecoveryArchive(created.backupPath, sha256File(created.backupPath), scratch);
    const manifestPath = join(scratch, '.memphis-recovery-manifest.json');
    const original = JSON.parse(readFileSync(manifestPath, 'utf8'));

    const rebuild = (manifest: Record<string, unknown>, name: string) => {
      writeFileSync(manifestPath, JSON.stringify(manifest));
      const dir = join(env.root, `rebuilt-${name}`);
      mkdirSync(dir);
      const target = join(dir, basename(created.backupPath));
      writeFileSync(
        target,
        gzipSync(
          Buffer.from(
            JSON.stringify({
              format: 'memphis-backup-v1',
              entries: files.map(({ path }) => ({
                path,
                kind: 'file',
                contentBase64: readFileSync(join(scratch, path)).toString('base64'),
              })),
            }),
          ),
        ),
      );
      writeFileSync(`${target}.sha256`, `${sha256File(target)}  ${basename(target)}\n`);
      return target;
    };

    // Historical manifest: legacy fields only, no watermark version/blocksDigest.
    const legacy = structuredClone(original);
    delete legacy.watermark.version;
    for (const chain of legacy.watermark.chains) delete chain.blocksDigest;
    const legacyArchive = rebuild(legacy, 'legacy');
    const drilled = await drillBackup(legacyArchive);
    expect(drilled).toMatchObject({
      manifestVerified: true,
      watermarkCoverage: 'legacy-head-only',
    });
    const restored = await restoreBackup({
      file: legacyArchive,
      into: join(env.root, 'recovered-legacy'),
      showProgress: false,
    });
    expect(restored.ok).toBe(true);
    expect(existsSync(join(restored.restoredPath, 'chains', 'journal', '000001.json'))).toBe(true);
    // The historical manifest is never rewritten in place.
    expect(JSON.parse(readFileSync(manifestPath, 'utf8')).watermark.version).toBeUndefined();

    // Modern watermark version without the required chain digest is refused.
    const modernMissing = structuredClone(original);
    delete modernMissing.watermark.chains[0].blocksDigest;
    expect(() => parseStandardRecoveryManifest(modernMissing)).toThrow(/block digest/);
    const modernArchive = rebuild(modernMissing, 'modern-missing');
    await expect(drillBackup(modernArchive)).rejects.toThrow(/block digest|watermark|manifest/i);
  }, 90_000);

  it('CLI publication reports present-uncertain and preserves the complete archive after a post-publication fsync failure', async () => {
    const env = workspace();
    const script = `
      import fs from 'node:fs';
      import { syncBuiltinESMExports } from 'node:module';
      const originalRename = fs.renameSync;
      let renamed = false;
      fs.renameSync = (from, to) => {
        originalRename(from, to);
        if (String(to).endsWith('.tar.gz')) renamed = true;
      };
      const originalFsync = fs.fsyncSync;
      fs.fsyncSync = (fd) => {
        if (renamed) {
          let isDir = false;
          try { isDir = fs.fstatSync(fd).isDirectory(); } catch {}
          if (isDir) throw Object.assign(new Error('synthetic fsync failure'), { code: 'EIO' });
        }
        return originalFsync(fd);
      };
      syncBuiltinESMExports();
      const { createBackup } = await import(${JSON.stringify(resolve('src/infra/cli/commands/backup.ts'))});
      const created = await createBackup({
        memphisRoot: process.env.FIXTURE_SOURCE,
        backupRoot: process.env.FIXTURE_BACKUPS,
        showProgress: false,
      });
      console.log(JSON.stringify({
        ok: true,
        publicationUncertain: created.publicationUncertain === true,
        backupPath: created.backupPath,
      }));
    `;
    const child = spawnSync(
      process.execPath,
      ['--import', 'tsx', '--input-type=module', '-e', script],
      {
        cwd: process.cwd(),
        env: {
          PATH: process.env.PATH,
          HOME: env.root,
          TMPDIR: env.root,
          FIXTURE_SOURCE: env.source,
          FIXTURE_BACKUPS: env.backups,
          MEMPHIS_HOME: env.source,
          MEMPHIS_DATA_DIR: env.source,
          MEMPHIS_ENV_FILE: join(env.root, 'fixture.env'),
          DATABASE_URL: `file:${join(env.root, 'runtime.sqlite')}`,
        },
        encoding: 'utf8',
        timeout: 60_000,
      },
    );
    expect(child.status, child.stderr).toBe(0);
    const output = JSON.parse(child.stdout.trim().split('\n').pop()!) as {
      ok: boolean;
      publicationUncertain: boolean;
      backupPath: string;
    };
    expect(output.publicationUncertain).toBe(true);
    expect(existsSync(output.backupPath)).toBe(true);
    const checked = await drillBackup(output.backupPath);
    expect(checked.manifestVerified).toBe(true);
  }, 90_000);

  it('standalone runner reports present-uncertain and preserves the archive after a post-publication fsync failure', () => {
    const env = workspace();
    const preload = join(env.root, 'preload.cjs');
    writeFileSync(
      preload,
      `const fs = require('node:fs');
const { syncBuiltinESMExports } = require('node:module');
let renamed = false;
const originalRename = fs.renameSync;
fs.renameSync = (from, to) => {
  originalRename(from, to);
  if (String(to).endsWith('.tar.gz')) renamed = true;
};
const originalFsync = fs.fsyncSync;
fs.fsyncSync = (fd) => {
  if (renamed) {
    let isDir = false;
    try { isDir = fs.fstatSync(fd).isDirectory(); } catch {}
    if (isDir) throw Object.assign(new Error('synthetic fsync failure'), { code: 'EIO' });
  }
  return originalFsync(fd);
};
syncBuiltinESMExports();`,
    );
    const result = spawnSync(
      process.execPath,
      [
        '--require',
        preload,
        resolve('scripts/scheduled-backup-runner.mjs'),
        '--data-dir',
        env.source,
      ],
      {
        cwd: env.root,
        env: { PATH: process.env.PATH, HOME: env.root, TMPDIR: env.root },
        encoding: 'utf8',
        timeout: 60_000,
      },
    );
    expect(result.status).toBe(1);
    const report = JSON.parse(result.stdout.trim()) as {
      ok: boolean;
      published: boolean;
      publicationState?: string;
      path?: string;
    };
    expect(report).toMatchObject({
      ok: false,
      published: true,
      publicationState: 'present-uncertain',
    });
    expect(report.path && existsSync(report.path)).toBe(true);
    expect(readRecoveryArchive(report.path!, sha256File(report.path!)).length).toBeGreaterThan(0);
  }, 90_000);
});
