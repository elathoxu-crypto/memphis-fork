import { createHash } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { STANDARD_ARCHIVE_FORMAT } from '../../src/infra/backup/recovery-format.js';
import { writeVerificationSidecar } from '../../src/infra/backup/sidecars.js';
import { cleanBackups } from '../../src/infra/cli/commands/backup.js';

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function fixture() {
  const backupRoot = mkdtempSync(join(tmpdir(), 'memphis-retention-revalidation-'));
  roots.push(backupRoot);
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
  function verified(file: string) {
    const ref = archive(file);
    writeVerificationSidecar(ref.path, {
      schemaVersion: 1,
      kind: 'backup-verification',
      archive: file,
      archiveSha256: ref.sha256,
      verifiedAt: ref.timestamp,
      ok: true,
      format: STANDARD_ARCHIVE_FORMAT,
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
  function archives(): string[] {
    return readdirSync(backupRoot)
      .filter((name) => name.endsWith('.tar.gz'))
      .sort();
  }
  return { backupRoot, archive, verified, archives };
}

describe('retention revalidation around onBeforeRemove', () => {
  it('keeps the older verified archive when the newer archive bytes change with the same length and mtime in the callback', async () => {
    const { backupRoot, verified, archives } = fixture();
    const old = verified('scheduled-2026-10-01-02-00.tar.gz');
    const newer = verified('scheduled-2026-10-02-02-00.tar.gz');
    const before = statSync(newer.path);
    const tampered = Buffer.from(readFileSync(newer.path));
    tampered[0] ^= 0x20;

    const hookCalls: string[] = [];
    const result = await cleanBackups({
      backupRoot,
      tag: 'scheduled',
      keep: 1,
      onBeforeRemove(file) {
        hookCalls.push(file);
        if (file !== old.file) return;
        writeFileSync(newer.path, tampered);
        utimesSync(newer.path, before.atime, before.mtime);
      },
    });

    expect(hookCalls).toEqual([old.file]);
    expect(statSync(newer.path).size).toBe(before.size);
    expect(statSync(newer.path).mtimeMs).toBe(before.mtimeMs);
    expect(readFileSync(newer.path)).toEqual(tampered);
    // The newer archive no longer matches its verified digest, so the older
    // known-good archive becomes the protected last-verified copy.
    expect(result.removed).toEqual([]);
    expect(result.protected).toContain(old.file);
    expect(existsSync(old.path)).toBe(true);
    expect(readFileSync(old.path, 'utf8')).toBe(old.file);
    expect(existsSync(newer.path)).toBe(true);
    expect(archives()).toEqual([newer.file, old.file].sort());
  });

  it('keeps the older verified archive when the newer archive gets a publication-pending marker in the callback', async () => {
    const { backupRoot, verified, archives } = fixture();
    const old = verified('scheduled-2026-10-01-02-00.tar.gz');
    const newer = verified('scheduled-2026-10-02-02-00.tar.gz');

    const hookCalls: string[] = [];
    const result = await cleanBackups({
      backupRoot,
      tag: 'scheduled',
      keep: 1,
      onBeforeRemove(file) {
        hookCalls.push(file);
        if (file !== old.file) return;
        writeFileSync(`${newer.path}.publication-pending`, 'publication pending\n');
      },
    });

    expect(hookCalls).toEqual([old.file]);
    expect(result.removed).toEqual([]);
    expect(result.protected).toContain(old.file);
    expect(result.protected).toContain(newer.file);
    expect(existsSync(`${newer.path}.publication-pending`)).toBe(true);
    expect(existsSync(old.path)).toBe(true);
    expect(readFileSync(old.path, 'utf8')).toBe(old.file);
    expect(existsSync(newer.path)).toBe(true);
    expect(archives()).toEqual([newer.file, old.file].sort());
  });

  it('does not delete a replacement regular file renamed over an unverified archive path during the callback', async () => {
    const { backupRoot, archive, verified, archives } = fixture();
    const old = archive('scheduled-2026-10-01-02-00.tar.gz');
    const newer = verified('scheduled-2026-10-02-02-00.tar.gz');
    const initialArchives = archives();

    const replacementSource = join(backupRoot, 'replacement-source');
    writeFileSync(replacementSource, 'replacement regular file');
    const replacementInode = lstatSync(replacementSource).ino;

    const hookCalls: string[] = [];
    const result = await cleanBackups({
      backupRoot,
      tag: 'scheduled',
      keep: 1,
      onBeforeRemove(file) {
        hookCalls.push(file);
        if (file !== old.file) return;
        renameSync(replacementSource, old.path);
      },
    });

    expect(hookCalls).toEqual([old.file]);
    expect(lstatSync(old.path).ino).toBe(replacementInode);
    expect(result.removed).not.toContain(old.file);
    expect(result.removed).toEqual([]);
    expect(existsSync(old.path)).toBe(true);
    expect(readFileSync(old.path, 'utf8')).toBe('replacement regular file');
    expect(existsSync(newer.path)).toBe(true);
    expect(archives()).toEqual(initialArchives);
  });

  it('rotates two verified archives normally, removing only the older archive and its sidecars', async () => {
    const { backupRoot, verified, archives } = fixture();
    const old = verified('scheduled-2026-10-01-02-00.tar.gz');
    const newer = verified('scheduled-2026-10-02-02-00.tar.gz');
    writeFileSync(`${old.path}.manifest.json`, '{"fixture":"old"}\n');
    writeFileSync(`${newer.path}.manifest.json`, '{"fixture":"new"}\n');
    const before = readdirSync(backupRoot).sort();

    const hookCalls: string[] = [];
    const result = await cleanBackups({
      backupRoot,
      tag: 'scheduled',
      keep: 1,
      onBeforeRemove(file) {
        hookCalls.push(file);
      },
    });

    expect(result.removed).toEqual([old.file]);
    expect(result.wouldRemove).toEqual([old.file]);
    expect(result.protected).toContain(newer.file);
    expect(hookCalls).toEqual([old.file]);
    const after = readdirSync(backupRoot).sort();
    expect(before.filter((name) => !after.includes(name)).sort()).toEqual(
      [
        old.file,
        `${old.file}.manifest.json`,
        `${old.file}.sha256`,
        `${old.file}.verification.json`,
      ].sort(),
    );
    expect(archives()).toEqual([newer.file]);
    for (const sidecar of [
      `${newer.path}`,
      `${newer.path}.sha256`,
      `${newer.path}.verification.json`,
      `${newer.path}.manifest.json`,
    ]) {
      expect(existsSync(sidecar)).toBe(true);
    }
    expect(existsSync(`${newer.path}.publication-pending`)).toBe(false);
  });
});
