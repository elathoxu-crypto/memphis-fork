import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterEach, describe, expect, it } from 'vitest';

import { writeBackupChain } from '../helpers/backup-chain.js';

const RUNNER = fileURLToPath(new URL('../../scripts/scheduled-backup-runner.mjs', import.meta.url));
const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'memphis-runner-publication-'));
  roots.push(root);
  const home = join(root, 'home');
  const tmp = join(root, 'tmp');
  const source = join(root, 'source');
  const backups = join(source, 'backups');
  mkdirSync(home, { recursive: true });
  mkdirSync(tmp, { recursive: true });
  mkdirSync(backups, { recursive: true });
  writeBackupChain(source);
  return { root, home, tmp, source, backups };
}

/** Clean child environment: no inherited MEMPHIS_* variables or host overrides. */
function childEnv(env: ReturnType<typeof fixture>) {
  return {
    PATH: process.env.PATH ?? '/usr/bin:/bin',
    HOME: env.home,
    TMPDIR: env.tmp,
  };
}

function runRunner(env: ReturnType<typeof fixture>, args: string[], preload?: string) {
  const nodeArgs = preload
    ? ['--require', preload, RUNNER, '--data-dir', env.source, ...args]
    : [RUNNER, '--data-dir', env.source, ...args];
  return spawnSync(process.execPath, nodeArgs, {
    cwd: env.root,
    env: childEnv(env),
    encoding: 'utf8',
    timeout: 60_000,
  });
}

function sha256File(path: string): string {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

function archiveFiles(backups: string): string[] {
  return readdirSync(backups)
    .filter((name) => name.endsWith('.tar.gz'))
    .sort();
}

function setMtime(path: string, iso: string): void {
  const time = new Date(iso);
  utimesSync(path, time, time);
}

function unlinkFailurePreload(env: ReturnType<typeof fixture>, target: string): string {
  const preload = join(env.root, 'fail-unlink.cjs');
  writeFileSync(
    preload,
    `const fs = require('node:fs');
const { syncBuiltinESMExports } = require('node:module');
const target = ${JSON.stringify(target)};
const originalUnlink = fs.unlinkSync;
fs.unlinkSync = (path) => {
  if (String(path) === target) {
    throw Object.assign(new Error('synthetic-unlink-sentinel'), { code: 'EIO' });
  }
  return originalUnlink(path);
};
syncBuiltinESMExports();`,
  );
  return preload;
}

function olderUnverifiedArchive(env: ReturnType<typeof fixture>, file: string): string {
  const path = join(env.backups, file);
  writeFileSync(path, `older archive: ${file}`);
  writeFileSync(`${path}.sha256`, `${sha256File(path)}  ${file}\n`);
  writeFileSync(`${path}.manifest.json`, '{"fixture":"old-manifest"}\n');
  writeFileSync(`${path}.verification-failure.json`, '{"fixture":"old-failure"}\n');
  setMtime(path, '2020-01-01T02:00:00.000Z');
  return path;
}

describe('standalone backup runner publication and retention', () => {
  it('reports present-uncertain on a post-rename directory sync failure, keeps the archive and pending marker, and preserves an older copy under --keep 1', () => {
    const env = fixture();
    const olderFile = 'scheduled-2020-01-01-02-00.tar.gz';
    const olderPath = join(env.backups, olderFile);
    writeFileSync(olderPath, 'older synthetic archive');
    setMtime(olderPath, '2020-01-01T02:00:00.000Z');

    const preload = join(env.root, 'fail-directory-sync.cjs');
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
    let isDirectory = false;
    try { isDirectory = fs.fstatSync(fd).isDirectory(); } catch {}
    if (isDirectory) {
      throw Object.assign(new Error('synthetic directory sync failure'), { code: 'EIO' });
    }
  }
  return originalFsync(fd);
};
syncBuiltinESMExports();`,
    );

    const result = runRunner(env, ['--keep', '1'], preload);
    expect(result.status, result.stderr).toBe(1);
    const report = JSON.parse(result.stdout.trim()) as {
      ok: boolean;
      published: boolean;
      publicationState?: string;
      path?: string;
      file?: string;
      tag?: string;
      checksum?: string;
    };
    expect(report).toMatchObject({
      ok: false,
      published: true,
      publicationState: 'present-uncertain',
      tag: 'scheduled',
    });
    expect(report.file).toMatch(/^scheduled-.*\.tar\.gz$/);

    const archivePath = report.path!;
    expect(archivePath).toBe(join(env.backups, report.file!));
    expect(existsSync(archivePath)).toBe(true);
    const digest = sha256File(archivePath);
    expect(report.checksum).toBe(`sha256:${digest}`);
    expect(readFileSync(`${archivePath}.sha256`, 'utf8').trim()).toBe(`${digest}  ${report.file}`);
    // The publication marker remains because retention/verification never completed.
    expect(existsSync(`${archivePath}.publication-pending`)).toBe(true);
    expect(existsSync(`${archivePath}.verification.json`)).toBe(false);
    // Cleanup never ran after the uncertain publication: the older copy survives.
    expect(existsSync(olderPath)).toBe(true);
    expect(readFileSync(olderPath, 'utf8')).toBe('older synthetic archive');
    expect(archiveFiles(env.backups)).toContain(olderFile);
  }, 90_000);

  it('on successful --keep 1 publication removes only the unprotected archive, keeps a pending-marked older archive and another class, and reports actual deletions', () => {
    const env = fixture();
    const pendingFile = 'scheduled-2020-01-01-02-00.tar.gz';
    const deletableFile = 'scheduled-2020-01-02-02-00.tar.gz';
    const otherClassFile = 'manual-2020-01-01-02-00.tar.gz';

    const pendingPath = join(env.backups, pendingFile);
    writeFileSync(pendingPath, 'pending synthetic archive');
    writeFileSync(`${pendingPath}.publication-pending`, 'publication pending\n');
    setMtime(pendingPath, '2020-01-01T02:00:00.000Z');

    const deletablePath = join(env.backups, deletableFile);
    writeFileSync(deletablePath, 'deletable synthetic archive');
    writeFileSync(`${deletablePath}.sha256`, `${sha256File(deletablePath)}  ${deletableFile}\n`);
    setMtime(deletablePath, '2020-01-02T02:00:00.000Z');

    const otherClassPath = join(env.backups, otherClassFile);
    writeFileSync(otherClassPath, 'manual class archive');
    writeFileSync(`${otherClassPath}.sha256`, `${sha256File(otherClassPath)}  ${otherClassFile}\n`);
    setMtime(otherClassPath, '2020-01-01T02:00:00.000Z');

    const before = archiveFiles(env.backups);
    const result = runRunner(env, ['--keep', '1']);
    expect(result.status, result.stderr).toBe(0);
    const report = JSON.parse(result.stdout.trim()) as {
      ok: boolean;
      path?: string;
      file?: string;
      cleanupDeleted?: string[];
    };
    expect(report.ok).toBe(true);
    expect(report.file).toMatch(/^scheduled-.*\.tar\.gz$/);
    expect(report.cleanupDeleted).toEqual([deletableFile]);

    const after = archiveFiles(env.backups);
    const actuallyRemoved = before.filter((file) => !after.includes(file)).sort();
    expect(actuallyRemoved).toEqual([...(report.cleanupDeleted ?? [])].sort());
    expect(after).toContain(report.file!);
    expect(after).toContain(pendingFile);
    expect(after).toContain(otherClassFile);
    expect(after).not.toContain(deletableFile);

    expect(existsSync(deletablePath)).toBe(false);
    expect(existsSync(`${deletablePath}.sha256`)).toBe(false);
    expect(existsSync(pendingPath)).toBe(true);
    expect(existsSync(`${pendingPath}.publication-pending`)).toBe(true);
    expect(readFileSync(otherClassPath, 'utf8')).toBe('manual class archive');
    // Successful publication removed its own pending marker and wrote evidence.
    const publishedPath = join(env.backups, report.file!);
    expect(existsSync(`${publishedPath}.publication-pending`)).toBe(false);
    expect(existsSync(`${publishedPath}.verification.json`)).toBe(true);
  }, 90_000);

  it('reports an archive-stage cleanupError, preserves all sidecars, and leaks no raw exception', () => {
    const env = fixture();
    const olderFile = 'scheduled-2020-01-01-02-00.tar.gz';
    const olderPath = olderUnverifiedArchive(env, olderFile);
    const before = readFileSync(olderPath);
    const preload = unlinkFailurePreload(env, olderPath);

    const result = runRunner(env, ['--keep', '1'], preload);
    expect(result.status, result.stderr).toBe(0);
    const report = JSON.parse(result.stdout.trim()) as {
      ok: boolean;
      path?: string;
      file?: string;
      cleanupDeleted?: string[];
      cleanupErrors?: Array<{ file: string; stage: string }>;
    };
    expect(report.ok).toBe(true);
    expect(report.file).toMatch(/^scheduled-.*\.tar\.gz$/);
    expect(report.cleanupDeleted).toEqual([]);
    expect(report.cleanupErrors).toEqual([{ file: olderFile, stage: 'archive' }]);
    expect(existsSync(join(env.backups, report.file!))).toBe(true);
    expect(existsSync(join(env.backups, `${report.file}.verification.json`))).toBe(true);
    expect(readFileSync(olderPath)).toEqual(before);
    for (const suffix of ['.sha256', '.manifest.json', '.verification-failure.json']) {
      expect(existsSync(`${olderPath}${suffix}`)).toBe(true);
    }
    expect(result.stdout).not.toContain('synthetic-unlink-sentinel');
    expect(result.stdout).not.toContain(olderPath);
    expect(result.stderr).not.toContain('synthetic-unlink-sentinel');
    expect(result.stderr).not.toContain(olderPath);
    expect(result.stderr).not.toContain('EIO');
  }, 90_000);

  it('reports a sidecar-stage cleanupError, deletes remaining sidecars, and leaks no raw exception', () => {
    const env = fixture();
    const olderFile = 'scheduled-2020-01-01-02-00.tar.gz';
    const olderPath = olderUnverifiedArchive(env, olderFile);
    const blockedSidecar = `${olderPath}.sha256`;
    const blockedBytes = readFileSync(blockedSidecar);
    const preload = unlinkFailurePreload(env, blockedSidecar);

    const result = runRunner(env, ['--keep', '1'], preload);
    expect(result.status, result.stderr).toBe(0);
    const report = JSON.parse(result.stdout.trim()) as {
      ok: boolean;
      path?: string;
      file?: string;
      cleanupDeleted?: string[];
      cleanupErrors?: Array<{ file: string; stage: string }>;
    };
    expect(report.ok).toBe(true);
    expect(report.file).toMatch(/^scheduled-.*\.tar\.gz$/);
    expect(report.cleanupDeleted).toEqual([olderFile]);
    expect(report.cleanupErrors).toEqual([{ file: olderFile, stage: 'sidecar' }]);
    expect(existsSync(join(env.backups, report.file!))).toBe(true);
    expect(existsSync(join(env.backups, `${report.file}.verification.json`))).toBe(true);
    expect(existsSync(olderPath)).toBe(false);
    expect(readFileSync(blockedSidecar)).toEqual(blockedBytes);
    expect(existsSync(`${olderPath}.manifest.json`)).toBe(false);
    expect(existsSync(`${olderPath}.verification-failure.json`)).toBe(false);
    expect(result.stdout).not.toContain('synthetic-unlink-sentinel');
    expect(result.stdout).not.toContain(olderPath);
    expect(result.stderr).not.toContain('synthetic-unlink-sentinel');
    expect(result.stderr).not.toContain(olderPath);
    expect(result.stderr).not.toContain('EIO');
  }, 90_000);

  it('reports a planning cleanupError after successful publication, keeps the new and older archives, and leaks no raw exception', () => {
    const env = fixture();
    const olderFile = 'scheduled-2020-01-01-02-00.tar.gz';
    const olderPath = olderUnverifiedArchive(env, olderFile);
    const olderBefore = readFileSync(olderPath);
    const preload = join(env.root, 'fail-planning.cjs');
    writeFileSync(
      preload,
      `const fs = require('node:fs');
const { syncBuiltinESMExports } = require('node:module');
const backupsDir = ${JSON.stringify(env.backups)};
let pendingRemoved = false;
const originalUnlink = fs.unlinkSync;
fs.unlinkSync = (path) => {
  const result = originalUnlink(path);
  if (String(path).endsWith('.publication-pending')) pendingRemoved = true;
  return result;
};
const originalReaddir = fs.readdirSync;
fs.readdirSync = (path, ...args) => {
  if (pendingRemoved && String(path) === backupsDir) {
    throw Object.assign(new Error('synthetic-planning-sentinel'), { code: 'EIO' });
  }
  return originalReaddir(path, ...args);
};
syncBuiltinESMExports();`,
    );

    const result = runRunner(env, ['--keep', '1'], preload);
    expect(result.status, result.stderr).toBe(0);
    const report = JSON.parse(result.stdout.trim()) as {
      ok: boolean;
      path?: string;
      file?: string;
      cleanupDeleted?: string[];
      cleanupErrors?: Array<{ file?: string; stage: string }>;
    };
    expect(report.ok).toBe(true);
    expect(report.file).toMatch(/^scheduled-.*\.tar\.gz$/);
    expect(report.cleanupDeleted).toEqual([]);
    expect(report.cleanupErrors).toEqual([{ stage: 'planning' }]);
    const publishedPath = join(env.backups, report.file!);
    expect(existsSync(publishedPath)).toBe(true);
    expect(existsSync(`${publishedPath}.verification.json`)).toBe(true);
    expect(existsSync(`${publishedPath}.publication-pending`)).toBe(false);
    expect(readFileSync(olderPath)).toEqual(olderBefore);
    for (const suffix of ['.sha256', '.manifest.json', '.verification-failure.json']) {
      expect(existsSync(`${olderPath}${suffix}`)).toBe(true);
    }
    expect(result.stdout).not.toContain('synthetic-planning-sentinel');
    expect(result.stdout).not.toContain(olderPath);
    expect(result.stderr).not.toContain('synthetic-planning-sentinel');
    expect(result.stderr).not.toContain(olderPath);
    expect(result.stderr).not.toContain('EIO');
  }, 90_000);

  it('leaves replacement sidecars alone after the planned archive is gone', () => {
    const env = fixture();
    const file = 'scheduled-2020-01-01-02-00.tar.gz';
    const old = olderUnverifiedArchive(env, file);
    const preload = join(env.root, 'swap-checksum.cjs');
    writeFileSync(
      preload,
      `const fs = require('node:fs');
const { syncBuiltinESMExports } = require('node:module');
const target = ${JSON.stringify(old)};
const unlink = fs.unlinkSync;
fs.unlinkSync = path => {
  const result = unlink(path);
  if (String(path) === target) {
    fs.writeFileSync(target + '.new', 'replacement');
    fs.renameSync(target + '.new', target + '.sha256');
  }
  return result;
};
syncBuiltinESMExports();`,
    );
    const result = runRunner(env, ['--keep', '1'], preload);
    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({ ok: true, cleanupDeleted: [file] });
    expect(existsSync(old)).toBe(false);
    expect(readFileSync(old + '.sha256', 'utf8')).toBe('replacement');
    expect(existsSync(old + '.manifest.json')).toBe(false);
  }, 90_000);
});
