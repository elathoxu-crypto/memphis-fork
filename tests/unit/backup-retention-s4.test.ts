import { createHash } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import {
  STANDARD_ARCHIVE_FORMAT,
  STANDARD_SOUL_POLICY_ARCHIVE_FORMAT,
} from '../../src/infra/backup/recovery-format.js';
import {
  backupClass,
  buildRecoverySetManifest,
  selectProtectedBackupFiles,
  writeRecoverySetSidecar,
  writeVerificationSidecar,
} from '../../src/infra/backup/sidecars.js';
import { cleanBackups } from '../../src/infra/cli/commands/backup.js';

function fixture() {
  const backupRoot = mkdtempSync(join(tmpdir(), 'memphis-retention-'));
  let minute = 0;
  function archive(file: string) {
    const path = join(backupRoot, file);
    const time = new Date(Date.UTC(2026, 11, 1, 0, minute++));
    writeFileSync(path, file);
    utimesSync(path, time, time);
    const sha256 = createHash('sha256').update(file).digest('hex');
    writeFileSync(`${path}.sha256`, `${sha256}  ${file}\n`);
    return { file, path, sha256, timestamp: time.toISOString() };
  }
  function verified(file: string, format: string = STANDARD_ARCHIVE_FORMAT) {
    const ref = archive(file);
    writeVerificationSidecar(ref.path, {
      schemaVersion: 1,
      kind: 'backup-verification',
      archive: file,
      archiveSha256: ref.sha256,
      verifiedAt: ref.timestamp,
      ok: true,
      format,
      ...(format === STANDARD_SOUL_POLICY_ARCHIVE_FORMAT
        ? { legacyTier2ReenrollmentRequired: true }
        : {}),
      manifestVerified: true,
      isolated: true,
      networkEgress: 'disabled',
      counts: { chainsChecked: 1, blocksChecked: 2, databasesChecked: 1, indexesChecked: 1 },
      identityChecked: true,
      credentialRecovery: 'not-included',
      credentialPackage: null,
    });
    return ref;
  }
  return { backupRoot, archive, verified };
}

describe('S4.7 recovery retention', () => {
  it('recognizes the exact class of both writers including collision and PID suffixes', () => {
    expect(backupClass('scheduled-2026-10-11-02-00.tar.gz')).toBe('scheduled');
    expect(backupClass('pre-update-2026-10-11-02-00-12.tar.gz')).toBe('pre-update');
    expect(backupClass('scheduled-2024-02-29_03-10-09-784.tar.gz')).toBe('scheduled');
    expect(backupClass('custom--tag-2024-02-29_03-10-09-7.tar.gz')).toBe('custom--tag');
    expect(backupClass('scheduled-manual-2026-10-11-02-00.tar.gz')).toBe('scheduled-manual');
    for (const file of [
      'scheduled-old.tar.gz',
      '../scheduled-2026-10-11-02-00.tar.gz',
      'scheduled-2026-02-29-02-00.tar.gz',
      'scheduled-2026-10-11-24-00.tar.gz',
      'scheduled-2026-10-11-02-00-01.tar.gz',
      'scheduled-2026-10-11-02-00.partial.tar.gz',
      'scheduled-2026-10-11-02-00.tar.gz.partial',
      'scheduled-2026-10-11_02-00-30.tar.gz',
      'scheduled-2026-10-11_02-00-60-10.tar.gz',
      'scheduled-2026-10-11_02-00-30-0.tar.gz',
      '_unknown-2026-10-11_02-00-30-7.tar.gz',
    ]) {
      expect(backupClass(file), file).toBeNull();
    }
  });

  it('keeps the most recent valid standard drill of each class even with newer broken evidence', () => {
    const { verified } = fixture();
    const old = verified('scheduled-2026-10-01-02-00.tar.gz');
    const last = verified('scheduled-2026-10-02-02-00-1.tar.gz');
    const manual = verified('manual-2026-10-03-02-00.tar.gz');
    const corrupt = verified('scheduled-2026-10-04_02-00-30-100.tar.gz');
    const stale = verified('scheduled-2026-10-05-02-00.tar.gz');
    const badChecksum = verified('scheduled-2026-10-06-02-00.tar.gz');
    writeFileSync(corrupt.path, 'changed after successful verification');
    writeFileSync(
      `${stale.path}.verification.json`,
      JSON.stringify({
        schemaVersion: 1,
        kind: 'backup-verification',
        ok: true,
        archive: stale.file,
        archiveSha256: stale.sha256,
        verifiedAt: stale.timestamp,
      }),
    );
    writeFileSync(`${badChecksum.path}.sha256`, 'broken');
    const { protectedFiles, reasons } = selectProtectedBackupFiles([
      corrupt,
      old,
      stale,
      manual,
      badChecksum,
      last,
    ]);
    expect(protectedFiles).toEqual(
      new Set([last.file, manual.file, corrupt.file, stale.file, badChecksum.file]),
    );
    expect(reasons[last.file]).toBe('last-verified-archive');
    expect(reasons[manual.file]).toBe('last-verified-archive');
    expect(reasons[corrupt.file]).toBe('checksum-mismatch');
  });

  it('protects the last verified new soul-policy standard archive and does not treat unknown or incomplete evidence as newer verification', () => {
    const { verified } = fixture();
    const old = verified('scheduled-2026-10-01-02-00.tar.gz');
    const current = verified(
      'scheduled-2026-10-02-02-00.tar.gz',
      STANDARD_SOUL_POLICY_ARCHIVE_FORMAT,
    );
    const invalid = verified(
      'scheduled-2026-10-03-02-00.tar.gz',
      STANDARD_SOUL_POLICY_ARCHIVE_FORMAT,
    );
    const invalidRecord = JSON.parse(readFileSync(invalid.path + '.verification.json', 'utf8'));
    delete invalidRecord.legacyTier2ReenrollmentRequired;
    writeFileSync(invalid.path + '.verification.json', JSON.stringify(invalidRecord));
    const unknown = verified('scheduled-2026-10-04-02-00.tar.gz', 'unknown-format');
    const selected = selectProtectedBackupFiles([old, current, invalid, unknown]);
    expect(selected.reasons[current.file]).toBe('last-verified-archive');
    expect(selected.protectedFiles.has(current.file)).toBe(true);
    // Non-destructive selector only; all original synthetic copies untouched.
    for (const ref of [old, current, invalid, unknown])
      expect(readFileSync(ref.path, 'utf8')).toBe(ref.file);
  });

  it('preserves all paired archives and malformed set markers without trusting package paths', async () => {
    const { archive, backupRoot } = fixture();
    const saved = archive('scheduled-2026-01-01-02-00.tar.gz');
    const newer = archive('scheduled-2026-01-02-02-00.tar.gz');
    const broken = archive('scheduled-2026-01-03-02-00.tar.gz');
    for (const ref of [saved, newer]) {
      writeRecoverySetSidecar(
        ref.path,
        buildRecoverySetManifest({
          archivePath: ref.path,
          credentialPackageDir: '../unknown-operator-location',
          credentialManifest: {
            packageId: 'fixture',
            manifestSha256: 'a'.repeat(64),
            entriesDecrypted: 1,
          },
          verifiedAt: ref.timestamp,
        }),
      );
    }
    writeFileSync(`${broken.path}.recovery-set.json`, '{invalid');
    writeFileSync(`${saved.path}.verification.json`, '{"ok":false}');
    const unpaired = archive('scheduled-2026-01-04-02-00.tar.gz');
    const result = await cleanBackups({ backupRoot, tag: 'scheduled', keep: 0 });
    expect(result.removed).toEqual([unpaired.file]);
    for (const ref of [saved, newer, broken]) {
      expect(readFileSync(ref.path, 'utf8')).toBe(ref.file);
      expect(existsSync(`${ref.path}.recovery-set.json`)).toBe(true);
    }
  });

  it('scopes dry-run and cleanup to generated files of one class, ignoring manifest spoofing', async () => {
    const { archive, backupRoot, verified } = fixture();
    const old = verified('scheduled-2026-10-01-02-00.tar.gz');
    const last = verified('scheduled-2026-10-02_02-00-20-234.tar.gz');
    const obsolete = archive('scheduled-2026-10-02-02-00-1.tar.gz');
    const newest = archive('scheduled-2026-10-03_02-00-20-99.tar.gz');
    const other = archive('scheduled-manual-2026-10-03-02-00.tar.gz');
    const custom = archive('scheduled-operator-copy.tar.gz');
    writeFileSync(
      join(backupRoot, 'manifest.json'),
      JSON.stringify({
        backups: [other, custom].map(({ file, timestamp }) => ({
          file,
          tag: 'scheduled',
          timestamp,
        })),
      }),
    );
    const options = { backupRoot, tag: 'scheduled', keep: 1 };
    const dry = await cleanBackups({ ...options, dryRun: true });
    expect(new Set(dry.wouldRemove)).toEqual(new Set([old.file, obsolete.file]));
    expect(existsSync(old.path)).toBe(true);
    const result = await cleanBackups(options);
    expect(result.removed).toEqual(dry.wouldRemove);
    for (const path of [
      old.path,
      `${old.path}.sha256`,
      `${old.path}.verification.json`,
      obsolete.path,
    ]) {
      expect(existsSync(path)).toBe(false);
    }
    for (const ref of [last, newest, other, custom]) {
      expect(readFileSync(ref.path, 'utf8')).toBe(ref.file);
    }
  });

  it('never selects directories, links, or archives with non-file sidecars for deletion', async () => {
    const { archive, backupRoot } = fixture();
    const operator = join(backupRoot, 'scheduled-2026-12-01-02-00.tar.gz');
    mkdirSync(operator);
    const sentinel = join(operator, 'marker');
    writeFileSync(sentinel, 'keep');
    const link = join(backupRoot, 'scheduled-2026-12-02-02-00.tar.gz');
    symlinkSync(sentinel, link);
    const suspicious = archive('scheduled-2026-12-03-02-00.tar.gz');
    symlinkSync(sentinel, `${suspicious.path}.verification.json`);
    const result = await cleanBackups({ backupRoot, tag: 'scheduled', keep: 0 });
    expect(result.removed).toEqual([]);
    expect(lstatSync(link).isSymbolicLink()).toBe(true);
    expect(readFileSync(sentinel, 'utf8')).toBe('keep');
    expect(existsSync(suspicious.path)).toBe(true);
    expect(lstatSync(`${suspicious.path}.verification.json`).isSymbolicLink()).toBe(true);
  });
});
