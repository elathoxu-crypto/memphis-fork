import { createHash } from 'node:crypto';
import {
  existsSync,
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

function setup() {
  const backupRoot = mkdtempSync(join(tmpdir(), 'memphis-retention-interleave-'));
  roots.push(backupRoot);
  let tick = 0;
  const add = (file: string, verified = true, at?: string) => {
    const path = join(backupRoot, file);
    const time = new Date(at ?? Date.UTC(2026, 10, 1, 0, tick++));
    const sha256 = createHash('sha256').update(file).digest('hex');
    writeFileSync(path, file);
    utimesSync(path, time, time);
    writeFileSync(`${path}.sha256`, `${sha256}  ${file}\n`);
    if (verified)
      writeVerificationSidecar(path, {
        schemaVersion: 1,
        kind: 'backup-verification',
        archive: file,
        archiveSha256: sha256,
        verifiedAt: time.toISOString(),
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
    return { file, path, sha256 };
  };
  const files = () => readdirSync(backupRoot).sort();
  const archives = () => files().filter((name) => name.endsWith('.tar.gz'));
  return { backupRoot, add, files, archives };
}

describe('retention interleavings around onBeforeRemove', () => {
  it.each(['remove', 'replace'] as const)(
    'keeps old archive on verification sidecar %s',
    async (mode) => {
      const { backupRoot, add, archives } = setup();
      const old = add('scheduled-2026-10-01-02-00.tar.gz');
      const newer = add('scheduled-2026-10-02-02-00.tar.gz');
      const initial = archives();
      const hooks: string[] = [];
      const result = await cleanBackups({
        backupRoot,
        tag: 'scheduled',
        keep: 1,
        onBeforeRemove(file) {
          hooks.push(file);
          if (file !== old.file) return;
          if (mode === 'remove') rmSync(`${old.path}.verification.json`);
          else writeFileSync(`${old.path}.verification.json`, '{"replaced":true}\n');
        },
      });
      expect(result).toMatchObject({ wouldRemove: [old.file], removed: [] });
      expect(hooks).toEqual([old.file]);
      expect(result.protected).toEqual(expect.arrayContaining([old.file, newer.file]));
      expect(readFileSync(old.path, 'utf8')).toBe(old.file);
      expect(readFileSync(newer.path, 'utf8')).toBe(newer.file);
      const sidecar = `${old.path}.verification.json`;
      if (mode === 'remove') expect(existsSync(sidecar)).toBe(false);
      else expect(readFileSync(sidecar, 'utf8')).toBe('{"replaced":true}\n');
      expect(archives()).toEqual(initial);
    },
  );
  it('keeps the older verified archive when it gains a recovery-set marker in the callback', async () => {
    const { backupRoot, add, archives } = setup();
    const old = add('scheduled-2026-10-01-02-00.tar.gz');
    const newer = add('scheduled-2026-10-02-02-00.tar.gz');
    const initial = archives();
    const hooks: string[] = [];
    const result = await cleanBackups({
      backupRoot,
      tag: 'scheduled',
      keep: 1,
      onBeforeRemove(file) {
        hooks.push(file);
        if (file === old.file) writeFileSync(`${old.path}.recovery-set.json`, '{}\n');
      },
    });
    expect(result).toMatchObject({ wouldRemove: [old.file], removed: [] });
    expect(hooks).toEqual([old.file]);
    expect(result.protected).toEqual(expect.arrayContaining([old.file, newer.file]));
    expect(existsSync(`${old.path}.recovery-set.json`)).toBe(true);
    expect(readFileSync(old.path, 'utf8')).toBe(old.file);
    expect(archives()).toEqual(initial);
  });
  it('blocks the second planned removal when the last verified copy is corrupted only between callbacks', async () => {
    const { backupRoot, add, files } = setup();
    const old = add('scheduled-2026-10-01-02-00.tar.gz');
    const middle = add('scheduled-2026-10-02-02-00.tar.gz');
    const survivor = add('scheduled-2026-10-03-02-00.tar.gz');
    const before = statSync(survivor.path);
    const hooks: string[] = [];
    const result = await cleanBackups({
      backupRoot,
      tag: 'scheduled',
      keep: 1,
      onBeforeRemove(file) {
        hooks.push(file);
        if (file !== old.file) return;
        const tampered = Buffer.from(readFileSync(survivor.path));
        tampered[0] ^= 0x20;
        writeFileSync(survivor.path, tampered);
        utimesSync(survivor.path, before.atime, before.mtime);
      },
    });
    expect(hooks).toEqual([middle.file, old.file]);
    expect(result).toMatchObject({
      wouldRemove: [middle.file, old.file],
      removed: [middle.file],
      kept: 2,
    });
    expect(result.protected).toEqual(expect.arrayContaining([old.file, survivor.file]));
    expect(existsSync(middle.path)).toBe(false);
    expect(existsSync(`${middle.path}.sha256`)).toBe(false);
    expect(readFileSync(old.path, 'utf8')).toBe(old.file);
    expect(statSync(survivor.path).size).toBe(before.size);
    expect(statSync(survivor.path).mtimeMs).toBe(before.mtimeMs);
    expect(readFileSync(survivor.path)).not.toEqual(Buffer.from(survivor.file));
    expect(files()).toEqual(expect.arrayContaining([old.file, survivor.file]));
    expect(files()).not.toContain(middle.file);
  });
  it('rotates normally with a timestamp tie and another class, comparing state and report', async () => {
    const { backupRoot, add, archives } = setup();
    const tie = '2026-10-02T02:00:00.000Z';
    const first = add('scheduled-2026-10-01-02-00.tar.gz', true, tie);
    const second = add('scheduled-2026-10-01-02-00-2.tar.gz', true, tie);
    const manual = add('manual-2026-10-01-02-00.tar.gz', true, '2026-10-01T02:00:00.000Z');
    const initial = archives();
    const hooks: string[] = [];
    const result = await cleanBackups({
      backupRoot,
      keep: 1,
      onBeforeRemove(file) {
        hooks.push(file);
      },
    });
    expect(result.removed).toHaveLength(1);
    expect(result.removed).toEqual(result.wouldRemove);
    expect(hooks).toEqual(result.removed);
    expect(result.protected).toHaveLength(2);
    expect(result.protected).toContain(manual.file);
    expect(result.kept).toBe(2);
    const removed = result.removed[0]!;
    const survivor = [first.file, second.file].find((file) => file !== removed)!;
    expect(result.protected).toContain(survivor);
    for (const suffix of ['', '.sha256', '.verification.json']) {
      expect(existsSync(join(backupRoot, `${removed}${suffix}`))).toBe(false);
    }
    for (const kept of [survivor, manual.file]) {
      expect(readFileSync(join(backupRoot, kept), 'utf8')).toBe(kept);
      expect(existsSync(join(backupRoot, `${kept}.sha256`))).toBe(true);
      expect(existsSync(join(backupRoot, `${kept}.verification.json`))).toBe(true);
    }
    expect(archives()).toEqual(initial.filter((name) => name !== removed));
  });
  it.each(['lost', 'replaced'] as const)(
    'keeps unverified archive when the only verified copy is %s in the callback',
    async (mode) => {
      const { backupRoot, add } = setup();
      const unverified = add('scheduled-2026-10-01-02-00.tar.gz', false);
      const verified = add('scheduled-2026-10-02-02-00.tar.gz');
      const checksumBefore = readFileSync(`${unverified.path}.sha256`);
      const hooks: string[] = [];
      const result = await cleanBackups({
        backupRoot,
        tag: 'scheduled',
        keep: 1,
        onBeforeRemove(file) {
          hooks.push(file);
          if (file !== unverified.file) return;
          if (mode === 'lost') rmSync(verified.path);
          else {
            const replacement = join(backupRoot, 'replacement-source');
            writeFileSync(replacement, 'replacement verified copy');
            renameSync(replacement, verified.path);
          }
        },
      });
      expect(result).toMatchObject({ wouldRemove: [unverified.file], removed: [] });
      expect(hooks).toEqual([unverified.file]);
      expect(result.protected).toContain(unverified.file);
      expect(readFileSync(unverified.path, 'utf8')).toBe(unverified.file);
      expect(existsSync(`${unverified.path}.sha256`)).toBe(true);
      expect(readFileSync(`${unverified.path}.sha256`)).toEqual(checksumBefore);
      expect(
        readdirSync(backupRoot)
          .filter((name) => name.endsWith('.tar.gz'))
          .sort(),
      ).toEqual(mode === 'lost' ? [unverified.file] : [verified.file, unverified.file].sort());
    },
  );
});
