import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { expect, it } from 'vitest';

it('legacy same-host destructive fresh-install script unconditionally exits before any prior work', () => {
  const text = readFileSync('scripts/fresh-install/06-fresh-install-and-restore.sh', 'utf8');
  // Static only: never launch this historical destructive script, even in a fixture.
  // Ignore shebang, comments and blank lines; the first two executable lines
  // are a single literal message and unconditional exit.
  const statements = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith('#'));
  expect(statements[0]).toMatch(/^printf '%s\\n' 'Fresh-install tear-down is disabled\..*' >&2$/);
  expect(statements[1]).toBe('exit 78');
  expect(text.indexOf('exit 78')).toBeLessThan(text.indexOf('set -Eeuo pipefail'));
  expect(text).toContain(
    'Historical implementation below is retained for audit only; unreachable.',
  );
});

it('quarterly drill uses explicit fresh isolated target and no runtime rebuild or legacy restore override', () => {
  const text = readFileSync('scripts/quarterly-restore-drill.sh', 'utf8');
  expect(text).toContain('RECOVERY_CONTAINER="$TMPDIR/restored"');
  expect(text).toContain('RESTORE_DIR="$RECOVERY_CONTAINER/data"');
  expect(text).toContain('backup restore "$BACKUP_FILE" --into "$RECOVERY_CONTAINER" --yes --json');
  expect(text).toContain('restore did not report the expected isolated data root');
  expect(text).toContain('backup drill "$BACKUP_FILE" --json');
  expect(text).not.toContain(`mkdir -p "$RESTORE_DIR"`);
  expect(text).not.toContain('MEMPHIS_DATA_DIR="$RESTORE_DIR"');
  expect(text).not.toContain('chain rebuild');
  expect(text).not.toContain('--pepper-restore');
});

it('quarterly drill orchestration succeeds with synthetic CLI only, checking the exact fresh recovery container', () => {
  const root = mkdtempSync(join(tmpdir(), 'memphis-quarterly-mock-'));
  const mock = join(root, 'node');
  const log = join(root, 'calls');
  const archive = join(root, 'fixture.tar.gz');
  const live = join(root, 'live');
  let recoveryContainer: string | undefined;
  try {
    mkdirSync(live, { mode: 0o700 });
    writeFileSync(join(live, 'sentinel'), 'live fixture');
    writeFileSync(archive, 'fixture archive marker');
    // A fake node executable handles every script CLI call. No Memphis
    // process, account, model, real archive, or actual service is invoked.
    writeFileSync(
      mock,
      [
        '#!/bin/sh',
        'set -eu',
        'test "$1" = bin/memphis.js && test "$2" = backup',
        'printf "%s\n" "$3" >> "$MOCK_CALLS"',
        'case "$3" in',
        `create) printf '{"backupPath": "%s"}\n' "$MOCK_ARCHIVE";;`,
        'verify) test "$4" = "$MOCK_ARCHIVE";;',
        'restore) test "$4" = "$MOCK_ARCHIVE" && test "$5" = --into && test ! -e "$6";',
        '  printf "%s\n" "$6" >> "$MOCK_CALLS";',
        `  mkdir -p "$6/data"; printf '{"restoredPath": "%s/data", "isolated": true}\n' "$6";;`,
        'drill) test "$4" = "$MOCK_ARCHIVE";;',
        '*) exit 99;;',
        'esac',
      ].join('\n') + '\n',
    );
    chmodSync(mock, 0o700);
    const child = spawnSync('/bin/bash', ['scripts/quarterly-restore-drill.sh'], {
      env: {
        PATH: root + ':/usr/bin:/bin',
        HOME: root,
        MEMPHIS_DATA_DIR: live,
        MOCK_CALLS: log,
        MOCK_ARCHIVE: archive,
      },
      encoding: 'utf8',
      timeout: 10000,
    });
    const calls = readFileSync(log, 'utf8').trim().split('\n');
    recoveryContainer = calls[3];
    expect(child.status, child.stderr + child.stdout).toBe(0);
    expect(calls.slice(0, 3)).toEqual(['create', 'verify', 'restore']);
    expect(recoveryContainer).toMatch(/^\/tmp\/memphis-drill-[^/]+\/restored$/);
    expect(calls[4]).toBe('drill');
    expect(child.stdout).toContain('recovered in isolation (not live cutover)');
    expect(existsSync(recoveryContainer)).toBe(false);
    expect(readFileSync(join(live, 'sentinel'), 'utf8')).toBe('live fixture');
  } finally {
    if (recoveryContainer && /^\/tmp\/memphis-drill-[^/]+\/restored$/.test(recoveryContainer)) {
      rmSync(recoveryContainer.slice(0, -'/restored'.length), { recursive: true, force: true });
    }
    rmSync(root, { recursive: true, force: true });
  }
});
