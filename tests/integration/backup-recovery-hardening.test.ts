import { execFileSync } from 'node:child_process';
import * as nodeCrypto from 'node:crypto';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { gzipSync } from 'node:zlib';

import Database from 'better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { readRecoveryArchive } from '../../scripts/recovery-archive.mjs';
import {
  authenticateVerificationRecord,
  verifyVerificationRecordAuthentication,
} from '../../scripts/recovery-auth.mjs';
import { acquireRecoveryLock, RECOVERY_LOCK_FILENAME } from '../../scripts/recovery-lock.mjs';
import {
  createCredentialRecoveryPackage,
  verifyCredentialRecoveryPackage,
} from '../../src/infra/backup/credential-package.js';
import {
  captureRecoveryWatermark,
  STANDARD_ARCHIVE_FORMAT,
} from '../../src/infra/backup/recovery-format.js';
import {
  buildRecoverySetManifest,
  selectProtectedBackupFiles,
  writeRecoverySetSidecar,
  writeVerificationSidecar,
  type BackupVerificationSidecar,
} from '../../src/infra/backup/sidecars.js';
import { cleanBackups, createBackup, drillBackup } from '../../src/infra/cli/commands/backup.js';
import { hashBlock } from '../../src/infra/storage/chain-adapter.js';
import { writeBackupChain } from '../helpers/backup-chain.js';
import { writeCredentialPackageFixture } from '../helpers/credential-package-fixture.js';

const PEPPER = 'synthetic-recovery-verification-pepper';
const roots: string[] = [];

afterEach(() => {
  vi.unstubAllEnvs();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function workspace() {
  const root = mkdtempSync(join(tmpdir(), 'memphis-s4-hardening-'));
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

function verificationRecord(
  file: string,
  sha256: string,
  verifiedAt = '2026-10-01T00:00:00.000Z',
): BackupVerificationSidecar {
  return {
    schemaVersion: 1,
    kind: 'backup-verification',
    archive: file,
    archiveSha256: sha256,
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

function manualArchive(
  backupRoot: string,
  file: string,
  options: {
    authenticated?: boolean;
    verifiedAt?: string;
    invalidMac?: boolean;
    record?: boolean;
  } = {},
) {
  const path = join(backupRoot, file);
  writeFileSync(path, file);
  const sha256 = createHash('sha256').update(file).digest('hex');
  writeFileSync(`${path}.sha256`, `${sha256}  ${file}\n`);
  if (options.record !== false) {
    const record = verificationRecord(file, sha256, options.verifiedAt);
    if (options.invalidMac) {
      const signed = authenticateVerificationRecord(
        record as unknown as Record<string, unknown>,
        PEPPER,
      ) as unknown as BackupVerificationSidecar;
      writeVerificationSidecar(path, {
        ...signed,
        authentication: { ...signed.authentication!, tag: 'a'.repeat(64) },
      });
    } else if (options.authenticated) {
      writeVerificationSidecar(path, record, { pepper: PEPPER });
    } else {
      writeVerificationSidecar(path, record);
    }
  }
  const timestamp = options.verifiedAt ?? '2026-10-01T00:00:00.000Z';
  return { file, path, sha256, timestamp };
}

function sha256File(path: string): string {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

describe('S4 recovery hardening — authenticated verification evidence', () => {
  it('CLI create records keyed verification evidence and retention protects the only created archive', async () => {
    const env = workspace();
    vi.stubEnv('MEMPHIS_VAULT_PEPPER', PEPPER);
    const created = await createBackup({
      memphisRoot: env.source,
      backupRoot: env.backups,
      tag: 'scheduled',
      showProgress: false,
    });
    const evidencePath = `${created.backupPath}.verification.json`;
    const record = JSON.parse(readFileSync(evidencePath, 'utf8')) as BackupVerificationSidecar;
    expect(record).toMatchObject({
      ok: true,
      archive: created.file,
      archiveSha256: created.checksum.slice('sha256:'.length),
      manifestVerified: true,
      credentialRecovery: 'not-included',
    });
    expect(record.authentication?.algorithm).toBe('scrypt-hmac-sha256-v1');
    expect(verifyVerificationRecordAuthentication(record, PEPPER)).toBe(true);
    expect(verifyVerificationRecordAuthentication(record, 'different-pepper-012345')).toBe(false);
    // A tampered field invalidates the authentication tag.
    expect(
      verifyVerificationRecordAuthentication(
        { ...record, counts: { ...record.counts, blocksChecked: 99 } },
        PEPPER,
      ),
    ).toBe(false);

    const cleanup = await cleanBackups({
      backupRoot: env.backups,
      tag: 'scheduled',
      keep: 0,
    });
    expect(cleanup.removed).toEqual([]);
    expect(cleanup.protected).toContain(created.file);
    expect(existsSync(created.backupPath)).toBe(true);
    const selected = selectProtectedBackupFiles(
      [{ file: created.file, path: created.backupPath, timestamp: new Date().toISOString() }],
      { pepper: PEPPER },
    );
    expect(selected.reasons[created.file]).toBe('last-verified-archive');

    // Without the external pepper the keyed record is never selected as
    // trusted, and is still protected instead of being treated as ordinary
    // deletable media.
    const withoutPepper = selectProtectedBackupFiles([
      { file: created.file, path: created.backupPath, timestamp: new Date().toISOString() },
    ]);
    expect(withoutPepper.reasons[created.file]).toBe('unverified-verification-authentication');
    expect(withoutPepper.protectedFiles.has(created.file)).toBe(true);
  }, 60_000);

  it('forged newer unauthenticated or badly authenticated evidence cannot displace an older trusted archive', async () => {
    const env = workspace();
    vi.stubEnv('MEMPHIS_VAULT_PEPPER', PEPPER);
    const old = manualArchive(env.backups, 'scheduled-2026-10-01-02-00.tar.gz', {
      authenticated: true,
      verifiedAt: '2026-10-01T02:00:00.000Z',
    });
    const forgedLegacy = manualArchive(env.backups, 'scheduled-2026-10-02-02-00.tar.gz', {
      verifiedAt: '2026-10-02T02:00:00.000Z',
    });
    const forgedInvalidMac = manualArchive(env.backups, 'scheduled-2026-10-03-02-00.tar.gz', {
      invalidMac: true,
      verifiedAt: '2026-10-03T02:00:00.000Z',
    });
    const archives = [old, forgedLegacy, forgedInvalidMac];
    const selected = selectProtectedBackupFiles(archives, { pepper: PEPPER });
    expect(selected.reasons[old.file]).toBe('last-verified-archive');
    expect(selected.protectedFiles.has(old.file)).toBe(true);
    expect(selected.reasons[forgedLegacy.file]).toBeUndefined();
    expect(selected.protectedFiles.has(forgedLegacy.file)).toBe(false);
    expect(selected.reasons[forgedInvalidMac.file]).toBe('invalid-verification-authentication');
    expect(selected.protectedFiles.has(forgedInvalidMac.file)).toBe(true);

    const cleanup = await cleanBackups({
      backupRoot: env.backups,
      tag: 'scheduled',
      keep: 1,
    });
    // Retention normally deletes the oldest archive with keep=1; the forged
    // newer records must not make the genuinely authenticated old archive
    // deletable. The forged plain record (unprotected) may be pruned.
    expect(cleanup.removed).toEqual([forgedLegacy.file]);
    expect(existsSync(old.path)).toBe(true);
    expect(existsSync(forgedInvalidMac.path)).toBe(true);
    expect(cleanup.protected).toContain(old.file);
    expect(cleanup.protected).toContain(forgedInvalidMac.file);
    expect(readFileSync(old.path, 'utf8')).toBe(old.file);
  });

  it('re-checks retention protection immediately before removing an archive', async () => {
    const env = workspace();
    vi.stubEnv('MEMPHIS_VAULT_PEPPER', PEPPER);
    const older = manualArchive(env.backups, 'scheduled-2026-10-01-02-00.tar.gz', {
      authenticated: true,
      verifiedAt: '2026-10-01T02:00:00.000Z',
    });
    manualArchive(env.backups, 'scheduled-2026-10-02-02-00.tar.gz', {
      authenticated: true,
      verifiedAt: '2026-10-02T02:00:00.000Z',
    });
    let hooked = 0;
    const cleanup = await cleanBackups({
      backupRoot: env.backups,
      tag: 'scheduled',
      keep: 1,
      onBeforeRemove(file) {
        hooked += 1;
        if (file === older.file) {
          // A concurrent writer/operator marks the archive as a recovery set
          // after retention planned its deletion.
          writeRecoverySetSidecar(
            older.path,
            buildRecoverySetManifest({
              archivePath: older.path,
              credentialPackageDir: '../unrelated',
              credentialManifest: {
                packageId: 'synthetic-fixture',
                manifestSha256: 'a'.repeat(64),
                entriesDecrypted: 1,
              },
              verifiedAt: '2026-10-03T00:00:00.000Z',
            }),
          );
        }
      },
    });
    expect(hooked).toBe(1);
    expect(cleanup.removed).toEqual([]);
    expect(cleanup.protected).toContain(older.file);
    expect(existsSync(older.path)).toBe(true);
  });
});

describe('S4 recovery hardening — watermark fail-closed and full chain digest', () => {
  it('captures a digest over every block so an older block change is detectable', () => {
    const env = workspace();
    const first = JSON.parse(
      readFileSync(join(env.source, 'chains', 'journal', '000001.json'), 'utf8'),
    ) as Record<string, unknown>;
    const second = {
      index: 2,
      chain: 'journal',
      timestamp: '2026-12-01T10:01:00.000Z',
      prev_hash: first.hash as string,
      data: { type: 'journal', content: 'second', tags: ['synthetic'] },
    };
    writeFileSync(
      join(env.source, 'chains', 'journal', '000002.json'),
      JSON.stringify({ ...second, hash: hashBlock(second as never, nodeCrypto) }),
    );
    const before = captureRecoveryWatermark(env.source);
    expect(before.chains[0].blocks).toBe(2);
    expect(before.chains[0].blocksDigest).toMatch(/^[a-f0-9]{64}$/);

    writeFileSync(
      join(env.source, 'chains', 'journal', '000001.json'),
      JSON.stringify({ ...first, data: { type: 'journal', content: 'changed older', tags: [] } }),
    );
    const after = captureRecoveryWatermark(env.source);
    expect(after.chains[0].lastBlockSha256).toBe(before.chains[0].lastBlockSha256);
    expect(after.chains[0].blocksDigest).not.toBe(before.chains[0].blocksDigest);
  });

  it('fails closed instead of recording an empty watermark for linked or unreadable sources', () => {
    const env = workspace();
    const link = join(env.source, 'chains', 'journal', 'linked.json');
    symlinkSync(join(env.source, 'chains', 'journal', '000001.json'), link);
    expect(() => captureRecoveryWatermark(env.source)).toThrow(/linked chain entry/);
    rmSync(link);
    if (typeof process.getuid === 'function' && process.getuid() !== 0) {
      const chainDir = join(env.source, 'chains', 'journal');
      const embeddingDir = join(env.source, 'embed');
      try {
        // chmod 000 on the chain directory makes enumeration fail with EACCES.
        execFileSync('chmod', ['000', chainDir]);
        expect(() => captureRecoveryWatermark(env.source)).toThrow();
        execFileSync('chmod', ['700', chainDir]);
        execFileSync('chmod', ['000', embeddingDir]);
        expect(() => captureRecoveryWatermark(env.source)).toThrow();
      } finally {
        execFileSync('chmod', ['700', chainDir, embeddingDir]);
      }
    }
  });

  it('rejects an archive whose older block was rewritten with a stale manifest watermark', async () => {
    const env = workspace();
    const first = JSON.parse(
      readFileSync(join(env.source, 'chains', 'journal', '000001.json'), 'utf8'),
    ) as Record<string, unknown>;
    const second = {
      index: 2,
      chain: 'journal',
      timestamp: '2026-12-01T10:01:00.000Z',
      prev_hash: first.hash as string,
      data: { type: 'journal', content: 'second', tags: ['synthetic'] },
    };
    writeFileSync(
      join(env.source, 'chains', 'journal', '000002.json'),
      JSON.stringify({ ...second, hash: hashBlock(second as never, nodeCrypto) }),
    );
    const created = await createBackup({
      memphisRoot: env.source,
      backupRoot: env.backups,
      showProgress: false,
    });
    const scratch = join(env.root, 'scratch');
    mkdirSync(scratch);
    const files = readRecoveryArchive(created.backupPath, sha256File(created.backupPath), scratch);

    const firstBody = { ...first };
    delete firstBody.hash;
    const changedFirst = {
      ...firstBody,
      data: { type: 'journal', content: 'rewritten older', tags: ['synthetic'] },
    };
    const rewrittenFirst = {
      ...changedFirst,
      hash: hashBlock(changedFirst as never, nodeCrypto),
    };
    const changedSecond = {
      index: 2,
      chain: 'journal',
      timestamp: '2026-12-01T10:01:00.000Z',
      prev_hash: rewrittenFirst.hash as string,
      data: { type: 'journal', content: 'second', tags: ['synthetic'] },
    };
    const rewrittenSecond = {
      ...changedSecond,
      hash: hashBlock(changedSecond as never, nodeCrypto),
    };
    for (const [rel, value] of [
      ['chains/journal/000001.json', rewrittenFirst],
      ['chains/journal/000002.json', rewrittenSecond],
    ] as const) {
      writeFileSync(join(scratch, rel), JSON.stringify(value));
    }
    const manifestPath = join(scratch, '.memphis-recovery-manifest.json');
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as {
      files: Array<{ path: string; bytes: number; sha256: string }>;
    };
    for (const entry of manifest.files) {
      if (entry.path.startsWith('chains/journal/')) {
        const bytes = readFileSync(join(scratch, entry.path));
        entry.bytes = bytes.byteLength;
        entry.sha256 = createHash('sha256').update(bytes).digest('hex');
      }
    }
    writeFileSync(manifestPath, JSON.stringify(manifest));

    const tamperedDir = join(env.root, 'tampered');
    mkdirSync(tamperedDir);
    const tamperedPath = join(tamperedDir, basename(created.backupPath));
    const archive = {
      format: 'memphis-backup-v1',
      entries: files.map(({ path }) => ({
        path,
        kind: 'file',
        contentBase64: readFileSync(join(scratch, path)).toString('base64'),
      })),
    };
    writeFileSync(tamperedPath, gzipSync(Buffer.from(JSON.stringify(archive), 'utf8')));
    writeFileSync(
      `${tamperedPath}.sha256`,
      `${sha256File(tamperedPath)}  ${basename(tamperedPath)}\n`,
    );
    await expect(drillBackup(tamperedPath)).rejects.toThrow(/watermark|manifest/i);
  }, 60_000);
});

describe('S4 recovery hardening — bounded reads, lock and audit isolation', () => {
  it('refuses symlinked, FIFO and oversized archive paths without following or blocking', () => {
    const env = workspace();
    const real = join(env.root, 'real.tar.gz');
    writeFileSync(real, 'x');
    const link = join(env.root, 'link.tar.gz');
    symlinkSync(real, link);
    expect(() =>
      readRecoveryArchive(link, createHash('sha256').update('x').digest('hex')),
    ).toThrow();

    const fifo = join(env.root, 'pipe.tar.gz');
    execFileSync('mkfifo', [fifo]);
    expect(() => readRecoveryArchive(fifo, '0'.repeat(64))).toThrow();

    const oversized = join(env.root, 'oversized.tar.gz');
    writeFileSync(oversized, '');
    truncateSync(oversized, 1024 ** 3 + 1);
    expect(() => readRecoveryArchive(oversized, '0'.repeat(64))).toThrow(/size|Invalid/);
  });

  it('credential export refuses a linked or oversized paired archive', async () => {
    const root = mkdtempSync(join(tmpdir(), 'memphis-s4-hardening-pkg-'));
    roots.push(root);
    const source = join(root, 'source');
    const fixture = writeCredentialPackageFixture(source);
    const rawEnv = {
      ...fixture.rawEnv,
      MEMPHIS_ENV_FILE: join(root, 'runtime.env'),
      MEMPHIS_RUNTIME_ROOT: join(root, 'runtime'),
      MEMPHIS_SECURITY_AUDIT_LOG_PATH: join(root, 'audit.jsonl'),
      MEMPHIS_TEST_ALLOW_AUDIT_WRITE: '1',
      VITEST: 'true',
    };
    const real = join(root, 'real.tar.gz');
    writeFileSync(real, 'archive-bytes');
    const link = join(root, 'link.tar.gz');
    symlinkSync(real, link);
    await expect(
      createCredentialRecoveryPackage({
        outDir: join(root, 'package-link'),
        dataDir: source,
        rawEnv,
        archivePath: link,
      }),
    ).rejects.toThrow(/PAIRED_ARCHIVE|unreadable/i);
    const oversized = join(root, 'oversized.tar.gz');
    writeFileSync(oversized, '');
    truncateSync(oversized, 1024 ** 3 + 1);
    await expect(
      createCredentialRecoveryPackage({
        outDir: join(root, 'package-oversized'),
        dataDir: source,
        rawEnv,
        archivePath: oversized,
      }),
    ).rejects.toThrow(/PAIRED_ARCHIVE_TOO_LARGE/);
  });

  it('serializes publication through an exclusive recoverable backup lock', async () => {
    const env = workspace();
    const first = await acquireRecoveryLock(env.backups, { timeoutMs: 100 });
    try {
      await expect(acquireRecoveryLock(env.backups, { timeoutMs: 60, pollMs: 10 })).rejects.toThrow(
        /locked/,
      );
      expect(existsSync(join(env.backups, RECOVERY_LOCK_FILENAME))).toBe(true);
    } finally {
      first.release();
    }
    const second = await acquireRecoveryLock(env.backups, { timeoutMs: 100 });
    second.release();
    expect(existsSync(join(env.backups, RECOVERY_LOCK_FILENAME))).toBe(false);
  });

  it('isolated drill suppresses live security-audit writes while explicit verification emits them', async () => {
    const root = mkdtempSync(join(tmpdir(), 'memphis-s4-hardening-audit-'));
    roots.push(root);
    const source = join(root, 'source');
    const fixture = writeCredentialPackageFixture(source);
    writeBackupChain(source);
    mkdirSync(join(source, 'embed'), { recursive: true });
    writeFileSync(
      join(source, 'embed', 'index-v1.json'),
      JSON.stringify({ version: 1, dim: 2, docs: [] }),
    );
    const db = new Database(join(source, 'memphis.db'));
    db.exec('CREATE TABLE memory (id INTEGER); INSERT INTO memory VALUES (1)');
    db.close();
    const auditPath = join(root, 'audit.jsonl');
    const rawEnv = {
      ...fixture.rawEnv,
      MEMPHIS_ENV_FILE: join(root, 'runtime.env'),
      MEMPHIS_RUNTIME_ROOT: join(root, 'runtime'),
      MEMPHIS_SECURITY_AUDIT_LOG_PATH: auditPath,
      MEMPHIS_TEST_ALLOW_AUDIT_WRITE: '1',
      VITEST: 'true',
    };
    const archive = await createBackup({
      memphisRoot: source,
      backupRoot: join(root, 'backups'),
      showProgress: false,
    });
    const packageDir = join(root, 'package');
    await createCredentialRecoveryPackage({
      outDir: packageDir,
      dataDir: source,
      archivePath: archive.backupPath,
      rawEnv,
    });
    expect(existsSync(auditPath)).toBe(true);
    rmSync(auditPath, { force: true });

    const verified = await verifyCredentialRecoveryPackage({
      packageDir,
      rawEnv,
      suppressAudit: true,
    });
    expect(verified.packageAuthenticated).toBe(true);
    expect(existsSync(auditPath)).toBe(false);

    await verifyCredentialRecoveryPackage({ packageDir, rawEnv });
    expect(existsSync(auditPath)).toBe(true);
    rmSync(auditPath, { force: true });

    const drilled = await drillBackup(archive.backupPath, {
      credentialPackageDir: packageDir,
      rawEnv,
      recordVerification: true,
    });
    expect(drilled.credentialRecovery).toBe('verified');
    expect(existsSync(auditPath)).toBe(false);
    const record = JSON.parse(
      readFileSync(`${archive.backupPath}.verification.json`, 'utf8'),
    ) as BackupVerificationSidecar;
    expect(verifyVerificationRecordAuthentication(record, fixture.pepper)).toBe(true);
  }, 240_000);
});
