#!/usr/bin/env node
// Scheduled backups with consistent SQLite snapshots and gated publication.

import { execFileSync } from 'node:child_process';
import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdtempSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
  chmodSync,
  renameSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';
import { inspectRecoveryArchive, sourceManifest } from './recovery-archive.mjs';
import { withNetworkEgressDisabled } from './recovery-network.mjs';
import {
  backupClass,
  planBackupRetention,
  PUBLICATION_PENDING_SUFFIX,
} from './recovery-retention.mjs';
import { authenticateVerificationRecord, usableRecoveryPepper } from './recovery-auth.mjs';
import { acquireRecoveryLock } from './recovery-lock.mjs';

import {
  cleanupDatabaseSnapshots,
  databaseSnapshotTarArgs,
  snapshotDatabases,
  tarWarningFlags,
  verifyDatabaseSnapshotEntries,
} from './backup-db-snapshot.mjs';
import {
  RECOVERY_MANIFEST_FILENAME,
  captureRecoveryWatermark,
  compareRecoveryWatermarks,
  isCredentialArchivePath,
} from './recovery-format.mjs';

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));

function getArg(name, fallback) {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : fallback;
}

function hasFlag(name) {
  return process.argv.includes(`--${name}`);
}

// Shared exclusion policy — the SAME file the CLI archiver reads
// (src/infra/cli/commands/backup.ts). This runner used to carry its own
// hand-written list, and it was the weaker of the two: it excluded no secret
// material at all, so nightly archives packed vault-entries.json,
// vault-state.json and site-secrets/*.htpasswd. Two writers, two lists, no
// drift alarm — that asymmetry is what this import removes.
function loadExcludePolicy() {
  const candidates = [join(SCRIPT_DIR, 'backup-exclude-policy.json')];
  for (const candidate of candidates) {
    try {
      const raw = readFileSync(candidate, 'utf8');
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed.excludePatterns)) {
        return parsed.excludePatterns.filter((p) => typeof p === 'string');
      }
    } catch {
      // try next candidate
    }
  }
  throw new Error(
    'backup-exclude-policy.json not found or malformed; refusing to archive. ' +
      'Without a known exclusion policy this runner would pack vault material. ' +
      'Checked: ' +
      candidates.join(', '),
  );
}

const DRY_RUN = hasFlag('dry-run');
// Refuse to touch the live data dir unless the caller passes --data-dir
// explicitly. `import()`ing this file executes main() — a measurement probe
// that imports the runner to inspect it will otherwise write a real archive
// and run retention against the operator's backups. Measured cost of that
// mistake, 2026-10-11: importing the module to read it deleted
// scheduled-2026-10-09-13-03.tar.gz via the keep=7 retention.
const EXPLICIT_DATA_DIR = hasFlag('data-dir');
if (!EXPLICIT_DATA_DIR && !DRY_RUN) {
  console.error(
    'refusing to run without an explicit --data-dir: this script writes archives ' +
      'and prunes old ones. Pass --data-dir <path> (and --dry-run to inspect only).',
  );
  process.exit(2);
}
const DATA_DIR = resolve(getArg('data-dir', join(homedir(), '.memphis')));
const BACKUPS_DIR = join(DATA_DIR, 'backups');
// Custom data roots are isolated by default. An external repository/database
// must be supplied explicitly; the standard live root uses this installation.
const REPO_ROOT = getArg(
  'repo-root',
  process.env.MEMPHIS_BACKUP_REPO_ROOT ??
    (DATA_DIR === join(homedir(), '.memphis') ? dirname(SCRIPT_DIR) : undefined),
);
const DATABASE_PATH = getArg('database-path', undefined);

const tag = getArg('tag', 'scheduled');
const keep = Number(getArg('keep', '7'));
if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(tag) || !Number.isSafeInteger(keep) || keep < 1) {
  console.error('Invalid backup tag or retention count');
  process.exit(2);
}
const excludePatterns = loadExcludePolicy();

// A partially-written archive must never be visible under its final name.
// `getBackupArchives()` filters on `.endsWith('.tar.gz')` and
// `backup-to-usb.sh` selects on `ls -t | head -1`, so a truncated file that
// kept the final name would be picked up as the newest "valid" backup.
// In-progress artifacts therefore carry this suffix, which sorts AFTER
// `.tar.gz` and is rejected by every consumer filter.
const PARTIAL_SUFFIX = '.partial';

const timestamp = new Date()
  .toISOString()
  .replace(/[:.]/g, '-')
  .replace(/T/, '_')
  .replace(/Z$/, '')
  .slice(0, 19);
const fileName = `${tag}-${timestamp}-${process.pid}.tar.gz`;
const backupPath = join(BACKUPS_DIR, fileName);
// Everything up to the final rename lands here.
const partialPath = `${backupPath}${PARTIAL_SUFFIX}`;

function ensureDir(p) {
  if (!existsSync(p)) mkdirSync(p, { recursive: true });
}

function sha256(file) {
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size < 0 || stat.size > 1024 ** 3) {
      throw new Error('Invalid archive file or size');
    }
    const hash = createHash('sha256');
    const chunk = Buffer.allocUnsafe(1024 * 1024);
    let total = 0;
    for (;;) {
      const count = readSync(fd, chunk, 0, chunk.length, null);
      if (count === 0) break;
      total += count;
      if (total > stat.size) throw new Error('Archive changed while reading');
      hash.update(chunk.subarray(0, count));
    }
    if (total !== stat.size) throw new Error('Archive changed while reading');
    return hash.digest('hex');
  } finally {
    closeSync(fd);
  }
}

function syncDirectory(path) {
  const fd = openSync(path, 'r');
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

function runnerArchiveEntries() {
  const entries = [];
  for (const file of readdirSync(BACKUPS_DIR)) {
    if (backupClass(file) !== tag) continue;
    const path = join(BACKUPS_DIR, file);
    const stat = lstatSync(path, { throwIfNoEntry: false });
    if (stat?.isFile()) entries.push({ file, path, mtimeMs: stat.mtimeMs });
  }
  return entries.sort((a, b) => a.mtimeMs - b.mtimeMs || a.file.localeCompare(b.file));
}

function cleanupOldBackups(keepN) {
  const cleanupErrors = [];
  if (!Number.isFinite(keepN) || keepN < 1) return { files: [], cleanupErrors };
  // Every archive of this tag counts towards `keep`, whether or not it has a
  // sidecar. Filtering on the sidecar first looked safer — an archive with no
  // digest is not one to delete — but it made retention blind in the other
  // direction: archives written before sidecars existed (three here) were
  // never counted and never removed, so the directory grew without bound and
  // `keep=7` did not mean seven archives.
  const pepper = process.env.MEMPHIS_VAULT_PEPPER;
  const selectionOptions = usableRecoveryPepper(pepper) ? { pepper } : {};
  let entries, plan;
  try {
    entries = runnerArchiveEntries();
    plan = planBackupRetention(entries, selectionOptions);
  } catch {
    // The archive has already been published. A failure to enumerate old
    // archives must not fall through to the pre-publication failure report.
    return { files: [], cleanupErrors: [{ stage: 'planning' }] };
  }
  const { protectedFiles, canRemove, canRemoveSidecar } = plan;
  const planned = entries
    .slice(0, Math.max(0, entries.length - keepN))
    .map((entry) => entry.file)
    .filter((f) => !protectedFiles.has(f));
  const files = [];
  for (const f of planned) {
    if (!canRemove(f)) continue;
    try {
      unlinkSync(join(BACKUPS_DIR, f));
      files.push(f); // Record archive deletion even if a sidecar cleanup fails.
    } catch {
      cleanupErrors.push({ file: f, stage: 'archive' });
      continue; // Preserve every verification sidecar if archive deletion failed.
    }
    const sidecar = join(BACKUPS_DIR, `${f}.sha256`);
    try {
      if (canRemoveSidecar(f, sidecar)) {
        if (existsSync(sidecar)) unlinkSync(sidecar);
      }
    } catch {
      cleanupErrors.push({ file: f, stage: 'sidecar' });
    }
    for (const suffix of ['.manifest.json', '.verification.json', '.verification-failure.json']) {
      const extra = join(BACKUPS_DIR, `${f}${suffix}`);
      try {
        if (canRemoveSidecar(f, extra)) unlinkSync(extra);
      } catch {
        cleanupErrors.push({ file: f, stage: 'sidecar' });
      }
    }
  }
  return { files, cleanupErrors };
}

async function runIsolatedDrill(archivePath, checksum) {
  return withNetworkEgressDisabled(() => {
    const root = mkdtempSync(join(tmpdir(), 'memphis-runner-drill-'));
    try {
      const { manifest, results } = inspectRecoveryArchive(archivePath, checksum, root);
      if (!manifest || results.blocksChecked === 0) {
        throw Object.assign(new Error('No verified chain in archive'), {
          reason: 'no-chain-data-in-archive',
        });
      }
      return { format: manifest.format, ...results };
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
}

async function main() {
  const tarArgs = [
    '-czf',
    partialPath,
    // Probed, not assumed: a hardcoded `--warning=` kills the archive on tar
    // builds that lack it, which is the same class of bug the macOS runner
    // hit in the CLI writer.
    ...tarWarningFlags(),
    // Shared policy — see loadExcludePolicy() above. Never hand-maintain a
    // second exclude list here; that is how vault material got into 6/7
    // nightly archives.
    ...excludePatterns,
    '-C',
    DATA_DIR,
    '.',
  ];

  if (DRY_RUN) {
    // Report the exact argv plus what the policy would drop, without
    // writing an archive. Exists so the contract test can prove the policy
    // on a real fixture tree instead of asserting on a hand-kept list.
    const excluded = [];
    // Match the same way tar does: pattern against BOTH `./name` and the
    // bare name, so `--exclude=*/vault-entries.json*` catches
    // `vault-entries.json.bak-diag-*` too. Comparing the pattern string to
    // the filename would silently report "not excluded" for the exact case
    // this whole policy exists to prevent.
    const matchers = excludePatterns.map((p) => {
      const body = p.replace(/^--exclude=/, '');
      // In tar exclusion patterns, * can span path separators. Restricting it
      // to one component silently missed deeply nested secret and temp files.
      const rx = new RegExp(
        '^' + body.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*') + '$',
      );
      // Also test the full relative path, so `--exclude=./site-secrets`
      // matches when the walk is already inside a subdirectory.
      return (name) => rx.test(name) || rx.test(`./${name}`) || rx.test(name.replace(/^\.\//, ''));
    });
    const walk = (rel) => {
      for (const name of readdirSync(join(DATA_DIR, rel))) {
        const child = rel === '.' ? name : join(rel, name);
        if (matchers.some((m) => m(child))) {
          excluded.push(`./${child}`);
          continue;
        }
        try {
          if (lstatSync(join(DATA_DIR, child)).isDirectory()) walk(child);
        } catch {
          /* raced away */
        }
      }
    };
    walk('.');
    console.log(JSON.stringify({ dryRun: true, tarArgs, excluded: excluded.sort() }, null, 2));
    return;
  }

  // The legacy timer uses the default scheduled tag. Never double-run
  // an occurrence owned by the persisted builtin or override a disabled job.
  const tasksFile = join(DATA_DIR, 'config/scheduler/tasks.json');
  if (tag === 'scheduled' && existsSync(tasksFile)) {
    const tasks = JSON.parse(readFileSync(tasksFile, 'utf8'));
    if (!Array.isArray(tasks)) throw new Error('Invalid scheduler state');
    if (
      tasks.some(
        (task) =>
          task.id === 'builtin-scheduled-backup' ||
          (task.command?.type === 'builtin' && task.command.job === 'scheduled-backup'),
      )
    ) {
      console.log(
        JSON.stringify({
          ok: true,
          published: false,
          skipped: true,
          reason: 'builtin-scheduler-authority',
        }),
      );
      return;
    }
  }
  process.umask(0o077);
  if (!lstatSync(DATA_DIR).isDirectory()) throw new Error('Invalid source directory');
  ensureDir(BACKUPS_DIR);
  if (!lstatSync(BACKUPS_DIR).isDirectory() || existsSync(backupPath))
    throw new Error('Unsafe publication target');
  const watermarkBefore = captureRecoveryWatermark(DATA_DIR);
  const dbSnapshot = await snapshotDatabases({
    memphisRoot: DATA_DIR,
    dataDir: REPO_ROOT ? join(resolve(REPO_ROOT), 'data') : undefined,
    databasePath:
      DATABASE_PATH ??
      (REPO_ROOT && process.env.DATABASE_URL?.startsWith('file:')
        ? resolve(REPO_ROOT, process.env.DATABASE_URL.slice(5))
        : undefined),
  });
  let manifestDir = null;
  try {
    if (!dbSnapshot.ok) {
      console.log(
        JSON.stringify({
          ok: false,
          published: false,
          reason: 'database-snapshot-failed',
          dbSnapshot,
        }),
      );
      process.exitCode = 1;
      return;
    }
    manifestDir = mkdtempSync(join(tmpdir(), 'memphis-runner-manifest-'));
    chmodSync(manifestDir, 0o700);
    const manifestBase = sourceManifest(
      DATA_DIR,
      fileName,
      dbSnapshot,
      watermarkBefore,
      manifestDir,
    );
    writeFileSync(
      join(manifestDir, RECOVERY_MANIFEST_FILENAME),
      `${JSON.stringify(manifestBase, null, 2)}\n`,
      { mode: 0o600, flag: 'wx' },
    );
    tarArgs.splice(
      -3,
      3,
      ...databaseSnapshotTarArgs(dbSnapshot, DATA_DIR),
      '-C',
      manifestDir,
      ...readdirSync(manifestDir),
    );
    writeFileSync(partialPath, '', { flag: 'wx', mode: 0o600 });
    let tarOk = false;
    let tarErr = '';
    try {
      execFileSync('tar', tarArgs, { stdio: 'pipe', env: { ...process.env, LC_ALL: 'C' } });
      tarOk = true;
    } catch {
      tarErr = 'Archive creation failed or input changed';
    }

    if (!tarOk) {
      console.log(
        JSON.stringify({ ok: false, published: false, error: tarErr, dbSnapshot }, null, 2),
      );
      process.exitCode = 1;
      return;
    }

    const size = statSync(partialPath).size;
    const checksum = sha256(partialPath);

    // Validate BEFORE publishing with an isolated extraction into a private
    // directory: manifest, forbidden credential paths, actual chain JSON
    // readability, SQLite integrity and index readability. A list-only check
    // is not a drill. drillOk still gates publication.
    let drillOk = false;
    let drillInfo = null;
    let drillError = null;
    let drillReason = null;
    let fileCount = 0;
    let listError = null;
    let entries = null;
    try {
      const listOutput = execFileSync('tar', ['-tzf', partialPath], {
        encoding: 'utf8',
        maxBuffer: 64 * 1024 * 1024,
      });
      const listed = listOutput.split('\n').filter(Boolean);
      verifyDatabaseSnapshotEntries(dbSnapshot, listed);
      entries = listed;
      fileCount = entries.length;
    } catch (e) {
      // tar's own stderr is the only thing that says WHY. Dropping it turned
      // five CI rounds into guesswork: the report said
      // `archive-not-listable` and nothing about which flag tar rejected.
      listError = `${e.message}${e.stderr ? ` | tar: ${String(e.stderr).trim()}` : ''}`;
    }
    if (entries) {
      try {
        const credentialEntry = entries.find((entry) => isCredentialArchivePath(entry));
        if (credentialEntry) {
          throw Object.assign(new Error('standard archive contains credential material'), {
            reason: 'credential-material-in-archive',
          });
        }
        drillInfo = await runIsolatedDrill(partialPath, checksum);
        drillOk = true;
      } catch (e) {
        drillError = 'Archive integrity check failed';
        drillReason = e.reason ?? 'archive-drill-failed';
      }
    }

    // Sidecar `.sha256` is what `memphis backup verify` reads as the expected
    // value (backup.ts readChecksumHex -> `${archive}${CHECKSUM_SUFFIX}`).
    // Written against the PARTIAL path and renamed with the archive, so a
    // published archive never exists without its digest.
    const captureWindow = compareRecoveryWatermarks(
      watermarkBefore,
      captureRecoveryWatermark(DATA_DIR),
    );
    if (!captureWindow.stable || sha256(partialPath) !== checksum)
      throw new Error('Source changed');
    const partialSidecar = `${partialPath}.sha256`;
    writeFileSync(partialSidecar, `${checksum}  ${fileName}\n`, {
      encoding: 'utf8',
      mode: 0o600,
      flag: 'wx',
      flush: true,
    });

    if (!drillOk) {
      // Do NOT rename. Keep the artifact for diagnosis but never expose it
      // under the final name; retention and USB both key off that name.
      console.log(
        JSON.stringify(
          {
            ok: false,
            published: false,
            reason: listError
              ? 'archive-not-listable'
              : (drillReason ?? 'no-chain-data-in-archive'),
            // Collected and then dropped: six CI rounds of this PR were spent
            // inferring the cause from the reason string alone. Whatever tar
            // said belongs in the report that says the archive is unusable.
            ...(listError ? { listError } : {}),
            ...(drillError ? { drillError } : {}),
            partial: partialPath,
            fileCount,
            dbSnapshot,
          },
          null,
          2,
        ),
      );
      process.exitCode = 1;
      return;
    }

    // Publish: the archive is the last file to become visible.
    const publishLock = await acquireRecoveryLock(BACKUPS_DIR);
    try {
      const finalSidecar = `${backupPath}.sha256`;
      if (existsSync(finalSidecar)) throw new Error('Checksum already exists');
      chmodSync(partialPath, 0o600);
      const manifestSidecar = `${backupPath}.manifest.json`;
      writeFileSync(
        manifestSidecar,
        `${JSON.stringify({ ...manifestBase, captureWindow }, null, 2)}\n`,
        { encoding: 'utf8', mode: 0o600, flag: 'wx', flush: true },
      );
      chmodSync(manifestSidecar, 0o600);
      const verificationSidecar = `${backupPath}.verification.json`;
      const verificationRecord = {
        schemaVersion: 1,
        kind: 'backup-verification',
        archive: fileName,
        archiveSha256: checksum,
        verifiedAt: new Date().toISOString(),
        ok: true,
        format: drillInfo.format,
        manifestVerified: true,
        isolated: true,
        networkEgress: 'disabled',
        counts: {
          chainsChecked: drillInfo.chainsChecked,
          blocksChecked: drillInfo.blocksChecked,
          databasesChecked: drillInfo.databasesChecked,
          indexesChecked: drillInfo.indexesChecked,
        },
        identityChecked: drillInfo.identityChecked,
        credentialRecovery: 'not-included',
        legacyTier2ReenrollmentRequired: drillInfo.legacyTier2ReenrollmentRequired,
        credentialPackage: null,
        watermark: manifestBase.watermark,
      };
      const partialFd = openSync(
        partialPath,
        constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
      );
      try {
        fsyncSync(partialFd);
      } finally {
        closeSync(partialFd);
      }
      const pendingPath = backupPath + PUBLICATION_PENDING_SUFFIX;
      writeFileSync(pendingPath, 'publication pending\n', { flag: 'wx', mode: 0o600, flush: true });
      syncDirectory(BACKUPS_DIR);
      renameSync(partialSidecar, finalSidecar);
      renameSync(partialPath, backupPath);
      let publicationUncertain = false;
      try {
        syncDirectory(BACKUPS_DIR);
        writeFileSync(
          verificationSidecar,
          `${JSON.stringify(
            usableRecoveryPepper(process.env.MEMPHIS_VAULT_PEPPER)
              ? authenticateVerificationRecord(verificationRecord, process.env.MEMPHIS_VAULT_PEPPER)
              : verificationRecord,
            null,
            2,
          )}\n`,
          { encoding: 'utf8', mode: 0o600, flag: 'wx', flush: true },
        );
        chmodSync(verificationSidecar, 0o600);
        syncDirectory(BACKUPS_DIR);
        unlinkSync(pendingPath);
        syncDirectory(BACKUPS_DIR);
      } catch {
        publicationUncertain = true;
      }
      if (publicationUncertain) {
        // The archive is complete and visible; evidence may be incomplete. Never report
        // published:false or delete them because a durability sync failed.
        console.log(
          JSON.stringify(
            {
              ok: false,
              published: true,
              publicationState: 'present-uncertain',
              path: backupPath,
              file: fileName,
              tag,
              size,
              checksum: `sha256:${checksum}`,
              fileCount,
              dbSnapshot,
              drillOk,
              format: drillInfo.format,
              manifestVerified: true,
              captureWindow,
            },
            null,
            2,
          ),
        );
        process.exitCode = 1;
        return;
      }

      // Retention runs AFTER publication, so it can only ever delete archives
      // that already passed validation. It reports actual deletes and optional
      // cleanupErrors like the CLI.
      const deleted = cleanupOldBackups(keep);
      console.log(
        JSON.stringify(
          {
            ok: true,
            path: backupPath,
            file: fileName,
            tag,
            size,
            checksum: `sha256:${checksum}`,
            fileCount,
            dbSnapshot,
            drillOk,
            format: drillInfo.format,
            manifestVerified: true,
            captureWindow,
            cleanupDeleted: deleted.files,
            ...(deleted.cleanupErrors.length ? { cleanupErrors: deleted.cleanupErrors } : {}),
          },
          null,
          2,
        ),
      );
    } finally {
      publishLock.release();
    }
  } finally {
    cleanupDatabaseSnapshots(dbSnapshot);
    if (manifestDir) rmSync(manifestDir, { recursive: true, force: true });
  }
}

main().catch(() => {
  console.log(
    JSON.stringify({ ok: false, published: false, error: 'Backup failed before publication' }),
  );
  process.exitCode = 1;
});
