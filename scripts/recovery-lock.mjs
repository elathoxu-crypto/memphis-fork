// Shared exclusive lock for backup publication, evidence and retention.
//
// Fail-closed single regular lock file created with O_CREAT|O_EXCL and no-follow.
// There is NO automatic stale reclaim: two concurrent reclaimers could remove a
// legitimate newer lock. A stale lock requires explicit manual offline recovery.
// Release verifies the same inode and owner token before unlinking, so a replaced
// or foreign lock is never removed; nothing is deleted recursively.
import { Buffer } from 'node:buffer';
import { randomBytes } from 'node:crypto';
import {
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  lstatSync,
  openSync,
  readSync,
  realpathSync,
  unlinkSync,
  writeSync,
} from 'node:fs';
import { join, resolve } from 'node:path';

export const RECOVERY_LOCK_FILENAME = '.memphis-backup.lock';
export const RECOVERY_LOCK_MAX_BYTES = 4096;

function assertPrivateRoot(backupRoot) {
  const requested = resolve(backupRoot);
  const stat = lstatSync(requested);
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new Error('Unsafe backup lock root');
  }
  if (typeof process.geteuid === 'function' && stat.uid !== process.geteuid()) {
    throw new Error('Unsafe backup lock root ownership');
  }
  if ((stat.mode & 0o022) !== 0) {
    throw new Error('Unsafe writable backup lock root');
  }
  const canonical = realpathSync(requested);
  if (canonical !== requested) {
    throw new Error('Unsafe backup lock root alias');
  }
  return canonical;
}

function readOwnerBounded(path) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (
      !stat.isFile() ||
      stat.nlink !== 1 ||
      stat.size < 0 ||
      stat.size > RECOVERY_LOCK_MAX_BYTES
    ) {
      return null;
    }
    const buffer = Buffer.alloc(stat.size + 1);
    let total = 0;
    while (total < buffer.length) {
      const count = readSync(fd, buffer, total, buffer.length - total, null);
      if (count === 0) break;
      total += count;
    }
    if (total !== stat.size) return null;
    const parsed = JSON.parse(buffer.subarray(0, total).toString('utf8'));
    if (
      !parsed ||
      typeof parsed !== 'object' ||
      typeof parsed.token !== 'string' ||
      !/^[a-f0-9]{32}$/.test(parsed.token)
    ) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  } finally {
    closeSync(fd);
  }
}

export async function acquireRecoveryLock(backupRoot, options = {}) {
  const timeoutMs = Number.isSafeInteger(options.timeoutMs) ? options.timeoutMs : 30_000;
  const pollMs = Number.isSafeInteger(options.pollMs) ? options.pollMs : 25;
  const root = assertPrivateRoot(backupRoot);
  const lockPath = join(root, RECOVERY_LOCK_FILENAME);
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    let fd;
    try {
      fd = openSync(
        lockPath,
        constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW,
        0o600,
      );
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error;
      let stat;
      try {
        stat = lstatSync(lockPath);
      } catch (statError) {
        if (statError?.code === 'ENOENT') continue;
        throw statError;
      }
      if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1) {
        throw new Error('Unsafe backup lock path');
      }
      if (Date.now() >= deadline) {
        throw new Error(
          'Backup store is locked by another process; manual offline lock recovery is required',
        );
      }
      await new Promise((resolveWait) => setTimeout(resolveWait, pollMs));
      continue;
    }
    const token = randomBytes(16).toString('hex');
    const record = JSON.stringify({
      schemaVersion: 1,
      pid: process.pid,
      token,
      createdAt: new Date().toISOString(),
    });
    writeSync(fd, record);
    fsyncSync(fd);
    const lockIdentity = fstatSync(fd);
    let released = false;
    return {
      lockPath,
      release() {
        if (released) return;
        released = true;
        try {
          const current = lstatSync(lockPath);
          const sameInode =
            current.isFile() &&
            !current.isSymbolicLink() &&
            current.dev === lockIdentity.dev &&
            current.ino === lockIdentity.ino;
          if (!sameInode) return;
          const owner = readOwnerBounded(lockPath);
          if (!owner || owner.token !== token) return;
          unlinkSync(lockPath);
        } catch {
          // Never remove an ambiguous or replaced lock path.
        } finally {
          closeSync(fd);
        }
      },
    };
  }
}
