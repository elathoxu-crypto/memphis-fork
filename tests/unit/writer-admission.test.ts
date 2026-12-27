import { spawnSync } from 'node:child_process';
import {
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { expect, it } from 'vitest';

import {
  verifyWriterAdmission,
  WRITER_SURFACES,
} from '../../src/infra/runtime/writer-admission.js';

it.skipIf(process.platform !== 'linux')(
  'candidate TS surface requires matching inherited fixture lease and refuses exclusive maintenance',
  () => {
    const root = mkdtempSync(join(tmpdir(), 'ogar-writer-ts-'));
    const state = join(root, 'state');
    mkdirSync(state, { mode: 0o700 });
    const marker = join(state, 'writer-admission.json');
    const path = join(state, 'writers.lock');
    let fd: number | undefined, exclusive: number | undefined;
    const flock = (mode: string, descriptor: number) => {
      const stdio: import('node:child_process').StdioOptions = Array.from(
        { length: descriptor + 1 },
        (_, idx) => (idx === descriptor ? descriptor : 'ignore'),
      );
      return spawnSync('/usr/bin/flock', [mode, '--nonblock', String(descriptor)], { stdio })
        .status;
    };
    try {
      expect(() => verifyWriterAdmission(root, ['ts-cli'], {})).not.toThrow();
      expect(existsSync(marker)).toBe(false);
      expect(() =>
        verifyWriterAdmission(root, ['ts-cli'], { MEMPHIS_WRITER_ADMISSION_REQUIRED: '1' }),
      ).toThrow('required enrollment marker missing');
      writeFileSync(
        marker,
        JSON.stringify({
          version: 1,
          scope: 'synthetic-fixture-only',
          protocol: 'memphis-writer-admission-v1',
          surfaces: WRITER_SURFACES,
        }),
        { mode: 0o600 },
      );
      fd = openSync(path, 'wx+', 0o600);
      const env = {
        MEMPHIS_WRITER_ADMISSION_REQUIRED: '1',
        MEMPHIS_WRITER_ADMISSION_SURFACE: 'ts-cli',
        MEMPHIS_WRITER_ADMISSION_FD: String(fd),
        MEMPHIS_WRITER_ADMISSION_LOCK: path,
        MEMPHIS_WRITER_ADMISSION_MODE: 'shared',
      };
      expect(() => verifyWriterAdmission(root, ['ts-cli'], env)).not.toThrow();
      expect(() => verifyWriterAdmission(root, ['ts-service'], env)).toThrow(
        'writer surface not admitted',
      );
      expect(() =>
        verifyWriterAdmission(root, ['ts-cli'], {
          ...env,
          MEMPHIS_WRITER_ADMISSION_MODE: 'exclusive',
        }),
      ).toThrow('writer surface not admitted');
      expect(flock('--unlock', fd)).toBe(0);
      exclusive = openSync(path, 'r+');
      expect(flock('--exclusive', exclusive)).toBe(0);
      expect(() => verifyWriterAdmission(root, ['ts-cli'], env)).toThrow('exclusive maintenance');
      closeSync(exclusive);
      exclusive = undefined;
      expect(() => verifyWriterAdmission(root, ['ts-cli'], env)).not.toThrow();
      writeFileSync(
        marker,
        JSON.stringify({
          version: 1,
          scope: 'production',
          protocol: 'memphis-writer-admission-v1',
          surfaces: WRITER_SURFACES,
        }),
      );
      expect(() => verifyWriterAdmission(root, ['ts-cli'], env)).toThrow(
        'production enrollment unavailable',
      );
    } finally {
      if (exclusive !== undefined) closeSync(exclusive);
      if (fd !== undefined) closeSync(fd);
      rmSync(root, { recursive: true, force: true });
    }
  },
);
