// The CLI and the standalone runner must make identical retention decisions.
import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
  readSync,
} from 'node:fs';
import { basename } from 'node:path';

import {
  STANDARD_ARCHIVE_FORMAT,
  STANDARD_SOUL_POLICY_ARCHIVE_FORMAT,
} from './recovery-format.mjs';
import {
  hasRecoveryAuthentication,
  usableRecoveryPepper,
  verifyVerificationRecordAuthentication,
} from './recovery-auth.mjs';

// CLI: tag-YYYY-MM-DD-HH-mm[-collision].tar.gz
// Runner: tag-YYYY-MM-DD_HH-mm-ss-pid.tar.gz
const cliName =
  /^([A-Za-z0-9_]+(?:-[A-Za-z0-9_]+)*)-([1-9]\d{3}-\d{2}-\d{2})-(\d{2})-(\d{2})(?:-([1-9]\d*))?\.tar\.gz$/;
const runnerName =
  /^([A-Za-z0-9][A-Za-z0-9_-]*)-([1-9]\d{3}-\d{2}-\d{2})_(\d{2})-(\d{2})-(\d{2})-([1-9]\d*)\.tar\.gz$/;

export const PUBLICATION_PENDING_SUFFIX = '.publication-pending';

export function backupClass(file) {
  const match = cliName.exec(file) ?? runnerName.exec(file);
  if (!match) return null;
  const [, tag, date, hours, minutes, extra, pid] = match;
  const suffix = pid ?? extra;
  if (suffix && !Number.isSafeInteger(Number(suffix))) return null;
  const seconds = pid ? extra : '00';
  const iso = `${date}T${hours}:${minutes}:${seconds}.000Z`;
  const parsed = Date.parse(iso);
  // Date.parse can roll 31 February or hour 24 into the next day.
  return Number.isFinite(parsed) && new Date(parsed).toISOString() === iso ? tag : null;
}

function regularFile(path) {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (stat && !stat.isFile()) throw new Error('Unsupported backup file type');
  return stat;
}

function withRegularFile(path, maxSize, read) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > maxSize) {
      throw new Error('Invalid backup file');
    }
    return read(fd);
  } finally {
    closeSync(fd);
  }
}

function readSidecar(path) {
  return withRegularFile(path, 2 * 1024 * 1024, (fd) => readFileSync(fd, 'utf8'));
}

function archiveDigest(path) {
  return withRegularFile(path, 1024 ** 3, (fd) => {
    const digest = createHash('sha256');
    const buffer = Buffer.allocUnsafe(128 * 1024);
    let length;
    while ((length = readSync(fd, buffer)) > 0) digest.update(buffer.subarray(0, length));
    return digest.digest('hex');
  });
}

function standardDrill(record, file) {
  return (
    record?.schemaVersion === 1 &&
    record.kind === 'backup-verification' &&
    record.ok === true &&
    record.archive === file &&
    typeof record.archiveSha256 === 'string' &&
    /^[a-f0-9]{64}$/.test(record.archiveSha256) &&
    (record.format === STANDARD_ARCHIVE_FORMAT ||
      (record.format === STANDARD_SOUL_POLICY_ARCHIVE_FORMAT &&
        typeof record.legacyTier2ReenrollmentRequired === 'boolean')) &&
    record.manifestVerified === true &&
    record.isolated === true &&
    record.networkEgress === 'disabled' &&
    record.credentialRecovery === 'not-included' &&
    record.credentialPackage == null &&
    typeof record.identityChecked === 'boolean' &&
    ['chainsChecked', 'blocksChecked', 'databasesChecked', 'indexesChecked'].every(
      (key) => Number.isSafeInteger(record.counts?.[key]) && record.counts[key] >= 0,
    ) &&
    typeof record.verifiedAt === 'string' &&
    Number.isFinite(Date.parse(record.verifiedAt)) &&
    new Date(record.verifiedAt).toISOString() === record.verifiedAt
  );
}

/** Rehash the archive and compare its checksum sidecar with the record digest. */
function archiveMatchesRecord(entry) {
  const checksum = readSidecar(`${entry.path}.sha256`).trim();
  return (
    checksum === `${entry.sha256}  ${entry.file}` && archiveDigest(entry.path) === entry.sha256
  );
}

/**
 * Keep all recovery sets. A newer marker cannot prove that the referenced
 * credential package is still available. Never follow a package reference
 * during cleanup, even to check whether the directory exists.
 *
 * Separately keep a verified standard archive per class. The class of an
 * authenticated record is only trusted after the associated archive bytes are
 * present and digest-verified: a valid-looking MAC over missing/corrupt bytes
 * must not suppress an older known-good legacy fallback. Every candidate is
 * rehashed before it can become the protected last-verified archive.
 *
 * With an external pepper, unauthenticated legacy records never count as
 * authenticated; they protect one archive per class only when that class has
 * no valid authenticated archive. Without a pepper, keyed records are
 * protected but never selected as trusted, and legacy records keep the
 * pre-upgrade integrity-only recognition (documented as weaker evidence).
 *
 * Ambiguous evidence can never displace an older success or authorize
 * removal of its own archive.
 */
export function selectProtectedBackupFiles(archives, options = {}) {
  const protectedFiles = new Set();
  const reasons = Object.create(null);
  const protect = (file, reason) => {
    protectedFiles.add(file);
    reasons[file] = reason;
  };
  const pepper = usableRecoveryPepper(options.pepper) ? options.pepper : null;
  const authenticatedCandidates = [];
  const legacyCandidates = [];
  for (const { file, path } of archives) {
    const tag = backupClass(file);
    try {
      if (regularFile(path + PUBLICATION_PENDING_SUFFIX)) {
        protect(file, 'publication-pending');
        continue;
      }
      if (!tag || basename(path) !== file || !regularFile(path)) {
        protect(file, 'unmanaged-archive');
        continue;
      }
      if (regularFile(`${path}.recovery-set.json`)) {
        protect(file, 'recovery-set');
        continue;
      }
      // Other sidecars can also be targets of a cleaner's unlink calls.
      regularFile(`${path}.manifest.json`);
      regularFile(`${path}.sha256`);
      const evidence = `${path}.verification.json`;
      if (!regularFile(evidence)) continue;
      const record = JSON.parse(readSidecar(evidence));
      if (!standardDrill(record, file)) {
        protect(file, 'unconfirmed-verification');
        continue;
      }
      const entry = { tag, path, file, sha256: record.archiveSha256, at: record.verifiedAt };
      if (hasRecoveryAuthentication(record)) {
        if (!pepper) {
          // A keyed record cannot be checked here; never treat it as
          // ordinary deletable media, and never select it as trusted.
          protect(file, 'unverified-verification-authentication');
          continue;
        }
        if (!verifyVerificationRecordAuthentication(record, pepper)) {
          protect(file, 'invalid-verification-authentication');
          continue;
        }
        authenticatedCandidates.push(entry);
      } else {
        legacyCandidates.push(entry);
      }
    } catch {
      protect(file, 'unsafe-or-unreadable');
    }
  }

  // Authenticated candidates: only a digest-verified archive establishes a
  // trusted authenticated class.
  const trustedAuthenticatedClasses = new Set();
  authenticatedCandidates.sort((a, b) => b.at.localeCompare(a.at) || b.file.localeCompare(a.file));
  for (const entry of authenticatedCandidates) {
    if (trustedAuthenticatedClasses.has(entry.tag)) continue;
    try {
      if (!archiveMatchesRecord(entry)) {
        protect(entry.file, 'checksum-mismatch');
        continue;
      }
      protect(entry.file, 'last-verified-archive');
      trustedAuthenticatedClasses.add(entry.tag);
    } catch {
      protect(entry.file, 'unsafe-or-unreadable');
    }
  }

  // Legacy (unauthenticated) candidates: verified only against their own
  // checksum/digest. When a pepper is configured they are fallback evidence
  // only for classes without any digest-verified authenticated archive.
  const retainedLegacyClasses = new Set(trustedAuthenticatedClasses);
  legacyCandidates.sort((a, b) => b.at.localeCompare(a.at) || b.file.localeCompare(a.file));
  for (const entry of legacyCandidates) {
    if (retainedLegacyClasses.has(entry.tag)) continue;
    try {
      if (!archiveMatchesRecord(entry)) {
        protect(entry.file, 'checksum-mismatch');
        continue;
      }
      protect(entry.file, pepper ? 'last-legacy-verified-archive' : 'last-verified-archive');
      retainedLegacyClasses.add(entry.tag);
    } catch {
      protect(entry.file, 'unsafe-or-unreadable');
    }
  }
  return { protectedFiles, reasons };
}

// Under the recovery lock, a plan names specific files, not reusable pathnames.
// A metadata match only identifies a removal target. It never authenticates
// the recovery copy on which removal depends.
function removalIdentity(path) {
  const stat = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  if (!stat) return null;
  if (!stat.isFile() || stat.nlink !== 1n) throw new Error('Unsafe retention target');
  return [stat.dev, stat.ino, stat.size, stat.ctimeNs, stat.mtimeNs].join(':');
}

const SIDECARS = ['.verification.json', '.sha256', '.manifest.json', '.verification-failure.json'];

function snapshot(entry) {
  const archive = removalIdentity(entry.path);
  if (!archive) throw new Error('Missing retention target');
  const sidecars = new Map();
  for (const suffix of SIDECARS) {
    const path = entry.path + suffix;
    sidecars.set(path, removalIdentity(path));
  }
  return { entry, archive, sidecars };
}

function unchanged(target) {
  const { entry, archive, sidecars } = target;
  if (
    regularFile(entry.path + PUBLICATION_PENDING_SUFFIX) ||
    regularFile(entry.path + '.recovery-set.json')
  )
    return false;
  for (const [path, original] of sidecars) {
    if (removalIdentity(path) !== original) return false;
  }
  return removalIdentity(entry.path) === archive;
}

/**
 * Use for one cleanup under the recovery lock. A verified candidate can
 * only be displaced by a verified survivor of the same class. Recheck that
 * pair, including the survivor's digest, instead of rescanning every class
 * on every removal. A change to either target cancels this removal.
 */
export function planBackupRetention(archives, options = {}) {
  const targets = new Map();
  for (const entry of archives) {
    try {
      targets.set(entry.file, snapshot(entry));
    } catch {
      // Unreadable targets are protected below.
    }
  }

  const { protectedFiles, reasons } = selectProtectedBackupFiles(archives, options);
  const survivors = new Map();
  for (const { file } of archives) {
    if (!targets.has(file)) protectedFiles.add(file);
    if (
      reasons[file] === 'last-verified-archive' ||
      reasons[file] === 'last-legacy-verified-archive'
    ) {
      survivors.set(backupClass(file), file);
    }
  }

  function canRemove(file) {
    const target = targets.get(file);
    if (!target || protectedFiles.has(file)) return false;
    const survivorFile = survivors.get(backupClass(file));
    const survivor = targets.get(survivorFile);
    try {
      // Even an unverified fallback is kept if the original survivor changed.
      if (survivorFile && (!survivor || !unchanged(survivor))) return false;
      const { entry, sidecars } = target;
      if (sidecars.get(entry.path + '.verification.json')) {
        if (!survivor) return false;
        const fresh = selectProtectedBackupFiles([survivor.entry, entry], options);
        const reason = fresh.reasons[survivorFile];
        if (reason !== 'last-verified-archive' && reason !== 'last-legacy-verified-archive')
          return false;
        if (fresh.protectedFiles.has(file) || !unchanged(survivor)) return false;
      }
      // Includes absence of verification for an originally unverified file.
      return unchanged(target);
    } catch {
      return false;
    }
  }

  // Check again after archive unlink. Never remove new or replaced evidence.
  function canRemoveSidecar(file, path) {
    const target = targets.get(file);
    const original = target?.sidecars.get(path);
    return Boolean(
      original && !regularFile(target.entry.path) && removalIdentity(path) === original,
    );
  }

  return { protectedFiles, canRemove, canRemoveSidecar };
}
