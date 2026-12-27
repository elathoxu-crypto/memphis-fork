import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  constants,
  fsyncSync,
  fstatSync,
  openSync,
  realpathSync,
  rmdirSync,
  existsSync,
  mkdirSync,
  lstatSync,
  mkdtempSync,
  readFileSync,
  readSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import readline from 'node:readline/promises';
import { fileURLToPath } from 'node:url';
import { gunzipSync, gzipSync } from 'node:zlib';

import chalk from 'chalk';
import cliProgress from 'cli-progress';
import { parse } from 'dotenv';

import {
  DATABASE_PLACEMENT_MANIFEST,
  cleanupDatabaseSnapshots,
  databaseSnapshotTarArgs,
  snapshotDatabases,
  tarWarningFlags,
  verifyDatabaseSnapshotEntries,
  type DatabaseSnapshotResult,
} from './backup-db-snapshot.js';
import {
  inspectRecoveryArchive,
  readRecoveryArchive,
  sourceManifest,
} from '../../../../scripts/recovery-archive.mjs';
import { acquireRecoveryLock } from '../../../../scripts/recovery-lock.mjs';
import { backupClass, planBackupRetention } from '../../../../scripts/recovery-retention.mjs';
import { getDataDir } from '../../../config/paths.js';
import { requireOperatorAuth } from '../../auth/operator-gate.js';
import {
  createCredentialRecoveryPackage,
  restoreCredentialRecoveryPackage,
  verifyCredentialRecoveryPackage,
} from '../../backup/credential-package.js';
import { withNetworkEgressDisabled } from '../../backup/network-egress.js';
import {
  captureRecoveryWatermark,
  compareRecoveryWatermarks,
  RECOVERY_MANIFEST_FILENAME,
} from '../../backup/recovery-format.js';
import {
  buildRecoverySetManifest,
  manifestSidecarPath,
  verificationFailureSidecarPath,
  verificationSidecarPath,
  writeManifestSidecar,
  writeRecoverySetSidecar,
  writeVerificationFailureSidecar,
  writeVerificationSidecar,
} from '../../backup/sidecars.js';
import { resolveDotEnvPath } from '../../config/dotenv-file.js';
import { FIELD_MUTABILITY, classifyField } from '../../config/mutability.js';
import { writePrivateAtomicFile } from '../../config/private-atomic-file.js';
import { envSchema } from '../../config/schema.js';
import { resolveInstallRoot } from '../../runtime/install-root.js';
import { resolveVaultPath } from '../../storage/vault-paths.js';
import type { CliContext } from '../context.js';
import { print } from '../utils/render.js';

/**
 * Shared backup exclusion policy — ONE source of truth for every archiver.
 *
 * Historically the CLI (`createArchive`) and the systemd runner
 * (`scripts/scheduled-backup-runner.mjs`) each kept their own hand-written
 * exclude list, and they disagreed: the runner excluded nothing secret at
 * all, and BOTH used literal paths (`--exclude=./vault-entries.json`) which
 * do not match suffixed variants. Measured on this host: `*.bak-diag-*`
 * vault copies present in 6/7 archives, `site-secrets/*.htpasswd` in 4/7.
 *
 * The policy lives in `scripts/backup-exclude-policy.json` so the plain-Node
 * runner can read it too (it cannot import TypeScript). Read relative to the
 * compiled module so it works from both `src/` (tsx) and `dist/`.
 */
const BACKUP_EXCLUDE_POLICY_FILE = 'backup-exclude-policy.json';

type BackupExcludePolicy = {
  excludePatterns: string[];
  fallbackExcludeNames: string[];
};

function readBackupExcludePolicy(): BackupExcludePolicy {
  const candidates = [
    resolve(
      dirname(fileURLToPath(import.meta.url)),
      '../../../../scripts',
      BACKUP_EXCLUDE_POLICY_FILE,
    ),
  ];
  for (const candidate of candidates) {
    try {
      const raw = readFileSync(candidate, 'utf8');
      const parsed = JSON.parse(raw) as Partial<BackupExcludePolicy>;
      if (Array.isArray(parsed.excludePatterns) && Array.isArray(parsed.fallbackExcludeNames)) {
        return {
          excludePatterns: parsed.excludePatterns.filter((p) => typeof p === 'string'),
          fallbackExcludeNames: parsed.fallbackExcludeNames.filter((n) => typeof n === 'string'),
        };
      }
    } catch {
      // try next candidate
    }
  }
  throw new Error(
    `Backup exclude policy not found or malformed: ${BACKUP_EXCLUDE_POLICY_FILE}. ` +
      'Refusing to archive without a known exclusion policy — an unfiltered ' +
      'archive would pack vault material. Checked: ' +
      candidates.join(', '),
  );
}

const BACKUP_EXCLUDE_POLICY = readBackupExcludePolicy();

/** tar argv entries (`--exclude=...`) shared by every archive path. */
export const BACKUP_EXCLUDE_PATTERNS: readonly string[] = BACKUP_EXCLUDE_POLICY.excludePatterns;

/** Top-level directory + file names the JSON fallback archiver must skip. */
export const FALLBACK_EXCLUDE_NAMES: readonly string[] = BACKUP_EXCLUDE_POLICY.fallbackExcludeNames;

/**
 * Basenames of secret material, WITHOUT the glob prefix and without the
 * trailing `*`. A name matches when it equals the base, or starts with
 * `base.` or `base-`, which covers `.bak-diag-*`, `.tmp`, `.old`.
 */
export const SECRET_BASENAME_PREFIXES: readonly string[] = [
  'vault-entries.json',
  'vault-state.json',
  '.tier2-passphrase',
  '.github-pat',
  'memphis.pid',
  'boot-failures.json',
];

export type BackupOptions = {
  backupRoot?: string;
  memphisRoot?: string;
  tag?: string;
  showProgress?: boolean;
  /** Optional directory containing databases outside memphisRoot. */
  dataDir?: string;
  /** Exact operational database path; an explicitly missing database is fatal. */
  databasePath?: string;
};

export type RestoreOptions = {
  file: string;
  backupRoot?: string;
  memphisRoot?: string;
  confirm?: boolean;
  showProgress?: boolean;
  /** Explicit fresh recovery container; the actual data root is returned. */
  into?: string;
  /** Legacy option, refused: standard archives cannot restore credentials. */
  pepperRestore?: string;
};

export type ManifestEntry = {
  file: string;
  tag: string;
  timestamp: string;
  size: number;
  checksum: string;
  fileCount: number;
};

type Manifest = {
  backups: ManifestEntry[];
  retentionPolicy: {
    keepDaily: number;
    keepWeekly: number;
    keepMonthly: number;
  };
};

type BackupArchiveEntry = {
  path: string;
  kind: 'dir' | 'file';
  contentBase64?: string;
};

type BackupArchive = {
  format: 'memphis-backup-v1';
  entries: BackupArchiveEntry[];
};

const BACKUP_SUFFIX = '.tar.gz';
/**
 * Suffix for an archive that is still being written. Anything carrying it is
 * in-flight or failed: it must not be listed, verified, retained, copied
 * offsite, or counted in backup health. Mirrors PARTIAL_SUFFIX in
 * scripts/scheduled-backup-runner.mjs — keep the two in sync.
 */
const PARTIAL_SUFFIX = '.partial';
const CHECKSUM_SUFFIX = '.sha256';
const DEFAULT_TAG = 'backup';
const DEFAULT_MANIFEST: Manifest = {
  backups: [],
  retentionPolicy: {
    keepDaily: 7,
    keepWeekly: 4,
    keepMonthly: 12,
  },
};

function getMemphisRoot(override?: string): string {
  return resolve(override ?? getDataDir());
}

function getBackupsRoot(options?: BackupOptions | RestoreOptions): string {
  return resolve(options?.backupRoot ?? join(getMemphisRoot(options?.memphisRoot), 'backups'));
}

function nowStamp(date = new Date()): string {
  const pad = (v: number) => String(v).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}-${pad(date.getHours())}-${pad(date.getMinutes())}`;
}

function normalizeTag(tag?: string): string {
  return (
    (tag ?? DEFAULT_TAG)
      .trim()
      .replace(/\s+/g, '-')
      .replace(/[^a-zA-Z0-9-_]/g, '-')
      .replace(/-+/g, '-')
      .replace(/^-|-$/g, '') || DEFAULT_TAG
  );
}

function createUniqueBackupFilename(backupRoot: string, tag?: string): string {
  const safeTag = normalizeTag(tag);
  const base = `${safeTag}-${nowStamp()}`;
  let candidate = `${base}${BACKUP_SUFFIX}`;
  let suffix = 1;

  while (
    [candidate, `${candidate}${PARTIAL_SUFFIX}`, `${candidate}${CHECKSUM_SUFFIX}`].some((file) =>
      existsSync(join(backupRoot, file)),
    )
  ) {
    candidate = `${base}-${suffix}${BACKUP_SUFFIX}`;
    suffix += 1;
  }

  return candidate;
}

function sha256ForFile(path: string): string {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size < 0 || stat.size > 1024 ** 3) {
      throw new Error('Expected regular archive');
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

function syncRecoveryDirectory(path: string): void {
  const fd = openSync(path, 'r');
  try {
    fsyncSync(fd);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code ?? '';
    if (!['EINVAL', 'ENOTSUP', 'EBADF'].includes(code)) throw error;
  } finally {
    closeSync(fd);
  }
}

function syncRecoveryFile(path: string): void {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

function checksumFilePathFor(archivePath: string): string {
  return `${archivePath}${CHECKSUM_SUFFIX}`;
}

function readChecksumHex(archivePath: string): string | undefined {
  const checksumPath = checksumFilePathFor(archivePath);
  if (!existsSync(checksumPath) || !lstatSync(checksumPath).isFile()) return undefined;
  const raw = readFileSync(checksumPath, 'utf8').trim();
  const [hex] = raw.split(/\s+/);
  return hex;
}

function humanSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 ** 2) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 ** 3) return `${(bytes / 1024 ** 2).toFixed(1)} MB`;
  return `${(bytes / 1024 ** 3).toFixed(2)} GB`;
}

function isTarExecutionError(error: unknown): boolean {
  return (
    error instanceof Error &&
    (['EPERM', 'EACCES', 'ENOENT'].includes((error as NodeJS.ErrnoException).code ?? '') ||
      /(spawnSync tar EPERM|spawnSync tar EACCES|tar is required)/.test(error.message))
  );
}

function tryReadFallbackArchive(archivePath: string): BackupArchive | null {
  let raw: Buffer;
  try {
    raw = gunzipSync(readFileSync(archivePath), { maxOutputLength: 1024 ** 3 });
  } catch {
    return null;
  }

  const text = raw.toString('utf8');
  if (!text.trimStart().startsWith('{')) {
    return null;
  }

  let parsed: BackupArchive;
  try {
    parsed = JSON.parse(text) as BackupArchive;
  } catch {
    return null;
  }

  if (parsed.format !== 'memphis-backup-v1' || !Array.isArray(parsed.entries)) {
    return null;
  }
  return parsed;
}

function fallbackArchiveEntriesToPaths(archive: BackupArchive): string[] {
  return archive.entries.map((entry) => (entry.kind === 'dir' ? `${entry.path}/` : entry.path));
}

type ArchiveListOptions = {
  tarList?: (archivePath: string) => string[];
};

// A real 21k-file operator archive exceeds Node's default 1 MiB buffer
// on verbose listing. Keep both listing paths bounded, but large enough
// for ordinary runtime backups; oversized listings still fail closed.
const MAX_TAR_LIST_BYTES = 64 * 1024 * 1024;

function tarListArchiveContents(archivePath: string): string[] {
  const out = execFileSync('tar', ['-tzf', archivePath], {
    encoding: 'utf8',
    maxBuffer: MAX_TAR_LIST_BYTES,
  });
  return out
    .split('\n')
    .map((v) => v.trim())
    .filter(Boolean);
}

// Apply the same glob patterns as tar to each path, including nested files.
// Excluded directories are skipped before recursion. The policy currently uses
// only * and ? wildcards; dots and other regexp characters remain literal.
const fallbackExcludeMatchers = BACKUP_EXCLUDE_PATTERNS.map((pattern) => {
  const glob = pattern.replace(/^--exclude=/, '');
  return new RegExp(
    '^' +
      glob
        .replace(/[.+^${}()|[\]\\]/g, '\\$&')
        .replace(/\*/g, '.*')
        .replace(/\?/g, '.') +
      '$',
  );
});

function collectFallbackArchiveEntries(
  root: string,
  relativePath = '.',
  excludedPaths: readonly string[] = [],
): BackupArchiveEntry[] {
  const currentRoot = relativePath === '.' ? root : join(root, relativePath);
  const entries: BackupArchiveEntry[] = [];

  for (const entry of readdirSync(currentRoot, { withFileTypes: true })) {
    const entryPath = relativePath === '.' ? entry.name : join(relativePath, entry.name);
    const normalizedPath = `./${entryPath.replace(/\\/g, '/')}`;
    if (fallbackExcludeMatchers.some((matcher) => matcher.test(normalizedPath))) continue;
    if (excludedPaths.includes(entryPath.replace(/\\/g, '/'))) continue;
    if (entry.isDirectory()) {
      entries.push({ path: entryPath, kind: 'dir' });
      entries.push(...collectFallbackArchiveEntries(root, entryPath, excludedPaths));
      continue;
    }

    if (entry.isFile()) {
      entries.push({
        path: entryPath,
        kind: 'file',
        contentBase64: readFileSync(join(root, entryPath)).toString('base64'),
      });
    }
  }

  return entries;
}

function createFallbackArchive(
  memphisRoot: string,
  backupPath: string,
  snapshot: DatabaseSnapshotResult,
  manifestDir?: string,
): void {
  const manifestEntry = manifestDir
    ? readdirSync(manifestDir).map((path) => ({
        path,
        kind: 'file' as const,
        contentBase64: readFileSync(join(manifestDir, path)).toString('base64'),
      }))
    : [];
  const archive: BackupArchive = {
    format: 'memphis-backup-v1',
    entries: [
      ...collectFallbackArchiveEntries(memphisRoot, '.', snapshot.excludedPaths),
      // The staged name, not the final path: the snapshot on disk is written
      // under STAGED_PREFIX, and the JSON fallback must carry the same
      // placement manifest the tar archive does, or restore would place the
      // database differently depending on which archiver produced it.
      ...snapshot.snapshotted.map(({ stagedPath }) => ({
        path: stagedPath,
        kind: 'file' as const,
        contentBase64: readFileSync(join(snapshot.snapshotDir, stagedPath)).toString('base64'),
      })),
      // Only when there is a snapshot: with no database the archiver produces
      // no manifest, and requiring one here would make a plain data backup
      // fail for no reason.
      ...(snapshot.snapshotted.length > 0
        ? [
            {
              path: DATABASE_PLACEMENT_MANIFEST,
              kind: 'file' as const,
              contentBase64: readFileSync(
                join(snapshot.snapshotDir, DATABASE_PLACEMENT_MANIFEST),
              ).toString('base64'),
            },
          ]
        : []),
      ...manifestEntry,
    ],
  };
  writeFileSync(backupPath, gzipSync(Buffer.from(JSON.stringify(archive), 'utf8')));
}

function ensureArchiveListableOrFallback(
  memphisRoot: string,
  backupPath: string,
  snapshot: DatabaseSnapshotResult,
  manifestDir?: string,
): void {
  try {
    tarListArchiveContents(backupPath);
  } catch (error) {
    if (!isTarExecutionError(error)) {
      throw error;
    }
    createFallbackArchive(memphisRoot, backupPath, snapshot, manifestDir);
  }
}

export function listArchiveContents(
  archivePath: string,
  options: ArchiveListOptions = {},
): string[] {
  const fallback = tryReadFallbackArchive(archivePath);
  if (fallback) {
    return fallbackArchiveEntriesToPaths(fallback);
  }

  try {
    return (options.tarList ?? tarListArchiveContents)(archivePath);
  } catch (error) {
    if (isTarExecutionError(error)) {
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(
        `tar listing failed and archive is not a Memphis fallback archive: ${message}`,
      );
    }

    throw error;
  }
}

function loadManifest(backupRoot: string): Manifest {
  const manifestPath = join(backupRoot, 'manifest.json');
  if (!existsSync(manifestPath)) return { ...DEFAULT_MANIFEST, backups: [] };
  if (!lstatSync(manifestPath).isFile()) throw new Error('Unsafe backup manifest');
  try {
    const parsed = JSON.parse(readFileSync(manifestPath, 'utf8')) as Manifest;
    return {
      retentionPolicy: parsed.retentionPolicy ?? DEFAULT_MANIFEST.retentionPolicy,
      backups: Array.isArray(parsed.backups) ? parsed.backups : [],
    };
  } catch {
    return { ...DEFAULT_MANIFEST, backups: [] };
  }
}

function saveManifest(backupRoot: string, manifest: Manifest): void {
  const manifestPath = join(backupRoot, 'manifest.json');
  writePrivateAtomicFile(manifestPath, JSON.stringify(manifest, null, 2));
}

function upsertManifestEntry(backupRoot: string, entry: ManifestEntry): void {
  const manifest = loadManifest(backupRoot);
  manifest.backups = [entry, ...manifest.backups.filter((b) => b.file !== entry.file)].sort(
    (a, b) => (a.timestamp < b.timestamp ? 1 : -1),
  );
  saveManifest(backupRoot, manifest);
}

function getBackupArchives(
  backupRoot: string,
  scope?: string,
): Array<ManifestEntry & { path: string; checksumPath?: string; stale: boolean }> {
  mkdirSync(backupRoot, { recursive: true });
  const manifest = loadManifest(backupRoot);
  // Preserve the first match for duplicate legacy entries.
  const byFile = new Map<string, ManifestEntry>();
  for (const entry of manifest.backups) {
    if (!byFile.has(entry.file)) byFile.set(entry.file, entry);
  }
  const now = Date.now();

  return (
    readdirSync(backupRoot)
      .filter((file) => file.endsWith(BACKUP_SUFFIX) && (!scope || backupClass(file) === scope))
      .filter((file) => lstatSync(join(backupRoot, file)).isFile())
      // Reject the `.partial` marker wherever it sits in the name, not only as
      // a trailing suffix. `endsWith(PARTIAL_SUFFIX)` alone was insufficient:
      // an in-flight archive is filtered out only because the marker happens
      // to come last, so any other placement — `<name>.partial.tar.gz` — was
      // listed as a valid backup. The marker is a contract, not a suffix.
      .filter((file) => !file.includes(PARTIAL_SUFFIX))
      .map((file) => {
        const path = join(backupRoot, file);
        const stat = statSync(path);
        const fromManifest = byFile.get(file);
        const checksumHex = readChecksumHex(path);
        const timestamp = fromManifest?.timestamp ?? stat.mtime.toISOString();
        return {
          file,
          path,
          tag: backupClass(file) ?? fromManifest?.tag ?? DEFAULT_TAG,
          timestamp,
          size: fromManifest?.size ?? stat.size,
          checksum:
            fromManifest?.checksum ?? (checksumHex ? `sha256:${checksumHex}` : 'sha256:missing'),
          fileCount: fromManifest?.fileCount ?? 0,
          checksumPath: existsSync(checksumFilePathFor(path))
            ? checksumFilePathFor(path)
            : undefined,
          stale: now - new Date(timestamp).getTime() > 7 * 24 * 60 * 60 * 1000,
        };
      })
      .sort((a, b) => b.timestamp.localeCompare(a.timestamp) || b.file.localeCompare(a.file))
  );
}

function resolveBackupFile(input: string, backupRoot: string): string {
  if (existsSync(input)) return resolve(input);
  const archives = getBackupArchives(backupRoot);
  const normalized = basename(input).replace(BACKUP_SUFFIX, '');
  const exact = archives.find(
    (a) => a.file === input || a.file.slice(0, -BACKUP_SUFFIX.length) === input,
  );
  const hits = archives.filter((a) => a.file.includes(normalized));
  const hit =
    exact ?? (hits.length === 1 && basename(input) === input && normalized ? hits[0] : undefined);
  if (!hit) throw new Error('Backup not found or ambiguous');
  return hit.path;
}

const REDACTED_ENV_FILENAME = '.env-redacted';

// Never preserve comments, unknown variables, multiline fragments, control
// settings or URLs with embedded credentials from the installation dotenv.
function safeConfigValue(key: string, value: string): boolean {
  if (
    !Object.hasOwn(FIELD_MUTABILITY, key) ||
    classifyField(key) === 'secret' ||
    !/^(?:DEFAULT_PROVIDER|GEN_[A-Z_]+|[A-Z_]+_(?:BASE_URL|VAULT_KEY|MODEL))$/.test(key) ||
    !/^[a-zA-Z0-9._:/-]+$/.test(value)
  )
    return false;
  if (!key.endsWith('_BASE_URL')) return true;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && !url.username && !url.password && !url.search && !url.hash;
  } catch {
    return false;
  }
}

function buildRedactedDotEnv(): string | null {
  const envPath = resolveDotEnvPath();
  if (!existsSync(envPath)) return null;
  if (!lstatSync(envPath).isFile()) throw new Error('Unsafe dotenv source');
  return (
    Object.entries(parse(readFileSync(envPath, 'utf8')))
      .filter(([key, value]) => safeConfigValue(key, value))
      .map(([key, value]) => key + '=' + value)
      .join('\n') + '\n'
  );
}

function createArchive(
  memphisRoot: string,
  backupPath: string,
  snapshot: DatabaseSnapshotResult,
  manifestDir?: string,
): void {
  const tarArgs = [
    '-czf',
    backupPath,
    // Keep live-file diagnostics available to the exit-1 classifier.
    ...tarWarningFlags(),
    // CRITICAL — never include vault or auth secrets. Culture requires
    // secrets to be vault-managed, not file-committed; backing them up
    // violates that and creates a leak path if an archive is
    // exfiltrated. Vault entries can be re-created from operator memory
    // + vault recovery flow (see docs/runbooks/RESTORE-FROM-BACKUP.md).
    //
    // The patterns come from the shared policy file, not a list kept
    // here: the systemd runner archiver is a second active writer and
    // the two lists silently drifted. Excludes are GLOBS — a literal
    // `--exclude=./vault-entries.json` misses `*.bak-diag-*` variants,
    // which is exactly how they reached 6/7 archives on this host.
    ...BACKUP_EXCLUDE_PATTERNS,
    ...databaseSnapshotTarArgs(snapshot, memphisRoot),
    ...(manifestDir ? ['-C', manifestDir, ...readdirSync(manifestDir)] : []),
  ];

  try {
    execFileSync('tar', tarArgs, {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, LC_ALL: 'C' },
    });
  } catch (error) {
    if (!isTarExecutionError(error)) throw new Error('Archive capture failed or source changed');
    createFallbackArchive(memphisRoot, backupPath, snapshot, manifestDir);
    return;
  }
  ensureArchiveListableOrFallback(memphisRoot, backupPath, snapshot, manifestDir);
}

/**
 * The path the runtime reads its database from, resolved the same way the
 * runtime resolves it: `DATABASE_URL` with the `file:` prefix stripped.
 */
export function resolveRuntimeDatabasePath(rawEnv: NodeJS.ProcessEnv = process.env): string | null {
  const databaseUrl = rawEnv.DATABASE_URL?.trim();
  if (!databaseUrl || !databaseUrl.startsWith('file:')) return null;
  const raw = databaseUrl.slice('file:'.length).trim();
  if (!raw) return null;
  return resolve(raw);
}

function withProgress<T>(label: string, enabled: boolean, fn: () => T): T {
  if (!enabled) {
    return fn();
  }

  const bar = new cliProgress.SingleBar(
    {
      format: `${label} [{bar}] {percentage}%`,
      hideCursor: true,
      clearOnComplete: true,
    },
    cliProgress.Presets.shades_classic,
  );

  bar.start(100, 10);
  // Sprint 3.2: track current value locally so we don't reach into the
  // bar's private state via `(bar as unknown as { value: number }).value`.
  // cli-progress mutates internal state on `update()`; tracking it
  // ourselves keeps the type contract honest and survives lib refactors.
  let progress = 10;
  const timer = setInterval(() => {
    progress = Math.min(90, progress + 10);
    bar.update(progress);
  }, 120);

  try {
    const result = fn();
    bar.update(100);
    return result;
  } finally {
    clearInterval(timer);
    bar.stop();
  }
}

function verifyChecksum(archivePath: string): {
  valid: boolean;
  expected?: string;
  actual: string;
} {
  const expected = readChecksumHex(archivePath);
  const actual = sha256ForFile(archivePath);
  if (!expected) return { valid: false, expected: undefined, actual };
  return { valid: expected === actual, expected, actual };
}

async function askRestoreConfirmation(file: string): Promise<boolean> {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  try {
    const ans = await rl.question(
      chalk.yellow(
        `Restore will extract ${basename(file)} to a fresh isolated recovery directory; live data is untouched. Continue? (yes/no): `,
      ),
    );
    return ans.trim().toLowerCase() === 'yes';
  } finally {
    rl.close();
  }
}

/**
 * Refuse to publish a backup that silently omits the runtime database.
 *
 * The restore drill verifies whatever databases ARE in the archive, so an
 * archive without the runtime database still reports "drill=pass" — the
 * operator reads a green line while the chat history and the search index
 * are missing. Measured on this host: seven consecutive archives carried
 * no runtime database (the build that produced them predated the snapshot
 * feature) and every one of them reported drill=pass.
 *
 * A failed backup is loud and recoverable. A silently incomplete one is
 * discovered only when the data is needed.
 */
/** Public DID descriptor recorded in the standard archive manifest. */
export function assertRuntimeDatabaseSnapshotted(
  snapshot: DatabaseSnapshotResult,
  runtimeDatabasePath: string | undefined,
): void {
  if (!runtimeDatabasePath) return;
  // No database on disk means nothing to lose — a fresh install has none.
  if (!existsSync(runtimeDatabasePath)) return;
  const target = resolve(runtimeDatabasePath);
  const captured = snapshot.snapshotted.some((entry) => resolve(entry.source) === target);
  if (captured) return;
  throw new Error(
    `Backup would omit the runtime database (${target}); refusing to publish an incomplete backup.`,
  );
}

export async function createBackup(options: BackupOptions = {}): Promise<{
  backupPath: string;
  file: string;
  tag: string;
  size: number;
  fileCount: number;
  checksum: string;
  dbSnapshot: DatabaseSnapshotResult;
  recoveryFormat: string;
  sourceStable: boolean;
  legacyTier2ReenrollmentRequired?: boolean;
  /** True when the archive is present but post-publication durability sync failed. */
  publicationUncertain?: boolean;
}> {
  const memphisRoot = getMemphisRoot(options.memphisRoot);
  const backupRoot = getBackupsRoot(options);
  mkdirSync(backupRoot, { recursive: true, mode: 0o700 });
  if (!lstatSync(memphisRoot).isDirectory() || !lstatSync(backupRoot).isDirectory())
    throw new Error('Invalid backup directory');

  const recoveryLock = await acquireRecoveryLock(backupRoot);
  try {
    const file = createUniqueBackupFilename(backupRoot, options.tag);
    const backupPath = join(backupRoot, file);
    const partialPath = `${backupPath}${PARTIAL_SUFFIX}`;
    // Reserve the name before the first await, and protect in-flight data too.
    writeFileSync(partialPath, '', { flag: 'wx', mode: 0o600 });
    const rawEnv = process.env;
    const useRuntimeDatabase = options.memphisRoot === undefined && rawEnv.NODE_ENV !== 'test';
    const databaseUrl = useRuntimeDatabase ? rawEnv.DATABASE_URL : undefined;
    if (databaseUrl && !databaseUrl.startsWith('file:')) {
      throw new Error('Backup requires a file: SQLite DATABASE_URL');
    }
    const runtimeDatabasePath =
      options.databasePath ?? (databaseUrl ? resolve(databaseUrl.slice(5)) : undefined);
    const watermarkBefore = captureRecoveryWatermark(memphisRoot);
    const snapshot = await snapshotDatabases({
      memphisRoot,
      dataDir:
        options.dataDir ??
        (useRuntimeDatabase ? resolve(rawEnv.MEMPHIS_RUNTIME_ROOT ?? '.', 'data') : undefined),
      databasePath: runtimeDatabasePath,
    });
    let manifestDir: string | null = null;
    try {
      if (!snapshot.ok) {
        throw new Error(`Database snapshot failed: ${snapshot.errors.join('; ')}`);
      }
      // Fail BEFORE the archive is written: an incomplete archive must never
      // reach the backups directory, not even as a partial file.
      assertRuntimeDatabaseSnapshotted(snapshot, runtimeDatabasePath);

      manifestDir = mkdtempSync(join(tmpdir(), 'memphis-recovery-manifest-'));
      const redacted = buildRedactedDotEnv();
      if (redacted !== null)
        writeFileSync(join(manifestDir, REDACTED_ENV_FILENAME), redacted, {
          mode: 0o600,
          flag: 'wx',
        });
      const manifestBase = sourceManifest(
        memphisRoot,
        file,
        snapshot,
        watermarkBefore,
        manifestDir,
      );
      writeFileSync(
        join(manifestDir, RECOVERY_MANIFEST_FILENAME),
        `${JSON.stringify(manifestBase, null, 2)}\n`,
        {
          mode: 0o600,
          flag: 'wx',
        },
      );

      withProgress('Creating backup', options.showProgress ?? true, () => {
        createArchive(memphisRoot, partialPath, snapshot, manifestDir ?? undefined);
      });

      const size = statSync(partialPath).size;
      const contents = listArchiveContents(partialPath);
      verifyDatabaseSnapshotEntries(snapshot, contents);
      const fileCount = contents.filter((entry) => !entry.endsWith('/')).length;
      const watermarkAfter = captureRecoveryWatermark(memphisRoot);
      const captureWindow = compareRecoveryWatermarks(watermarkBefore, watermarkAfter);
      if (!captureWindow.stable) throw new Error('Backup source changed during capture');
      const checksumHex = sha256ForFile(partialPath);
      const partialSidecar = checksumFilePathFor(partialPath);
      writeFileSync(partialSidecar, `${checksumHex}  ${file}\n`, {
        flag: 'wx',
        mode: 0o600,
        flush: true,
      });
      // Validate the same private bytes that will be published, including the
      // serialized manifest, SQLite placement and chain reader contract.
      const checked = await drillBackup(partialPath, { lockHeld: true });
      if (!checked.manifestVerified || (options.tag === 'scheduled' && !checked.blocksChecked)) {
        throw new Error('Backup did not contain the required recovery evidence');
      }
      if (sha256ForFile(partialPath) !== checksumHex)
        throw new Error('Archive changed during validation');
      chmodSync(partialPath, 0o600);
      // Flush archive bytes and checksum sidecar before publication rename.
      syncRecoveryFile(partialPath);
      writeManifestSidecar(backupPath, { ...manifestBase, captureWindow });
      // The CLI's own successful drill is recorded for the final archive name
      // so retention can recognize this published archive as verified. With the
      // external vault pepper available the record is authenticated evidence.
      writeVerificationSidecar(
        backupPath,
        {
          schemaVersion: 1,
          kind: 'backup-verification',
          archive: file,
          archiveSha256: checksumHex,
          verifiedAt: checked.verifiedAt,
          ok: true,
          format: checked.format,
          manifestVerified: checked.manifestVerified,
          isolated: true,
          networkEgress: 'disabled',
          counts: {
            chainsChecked: checked.chainsChecked,
            blocksChecked: checked.blocksChecked,
            databasesChecked: checked.databasesChecked,
            indexesChecked: checked.indexesChecked,
          },
          identityChecked: checked.identityChecked,
          credentialRecovery: checked.credentialRecovery,
          ...(checked.legacyTier2ReenrollmentRequired !== undefined
            ? { legacyTier2ReenrollmentRequired: checked.legacyTier2ReenrollmentRequired }
            : {}),
          credentialPackage: null,
          watermark: manifestBase.watermark,
        },
        { pepper: rawEnv.MEMPHIS_VAULT_PEPPER },
      );

      const entry: ManifestEntry = {
        file,
        tag: normalizeTag(options.tag),
        timestamp: new Date().toISOString(),
        size,
        checksum: `sha256:${checksumHex}`,
        fileCount,
      };
      upsertManifestEntry(backupRoot, entry);
      renameSync(partialSidecar, checksumFilePathFor(backupPath));
      renameSync(partialPath, backupPath);
      let publicationUncertain = false;
      try {
        syncRecoveryDirectory(backupRoot);
      } catch {
        // The archive and sidecars are complete and visible; report uncertainty
        // explicitly instead of pretending publication failed or deleting them.
        publicationUncertain = true;
      }

      return {
        backupPath,
        file,
        tag: entry.tag,
        size,
        fileCount,
        checksum: entry.checksum,
        dbSnapshot: snapshot,
        recoveryFormat: manifestBase.format,
        legacyTier2ReenrollmentRequired: checked.legacyTier2ReenrollmentRequired,
        sourceStable: captureWindow.stable,
        ...(publicationUncertain ? { publicationUncertain: true } : {}),
      };
    } finally {
      cleanupDatabaseSnapshots(snapshot);
      if (manifestDir) rmSync(manifestDir, { recursive: true, force: true });
    }
  } finally {
    recoveryLock.release();
  }
}

export async function listBackups(options: BackupOptions = {}): Promise<{
  backups: Array<ManifestEntry & { path: string; stale: boolean; checksumPath?: string }>;
  totalSize: number;
}> {
  const backups = getBackupArchives(getBackupsRoot(options));
  return {
    backups,
    totalSize: backups.reduce((sum, b) => sum + b.size, 0),
  };
}

/**
 * Verify every archive in the backup directory in one pass.
 *
 * Returns ok=false when ANY archive fails integrity checks (mismatched
 * checksum, unsafe entries, listing failure). Used by `memphis backup list
 * --verify` and as the data source for the doctor-v2 backup-integrity row.
 *
 * Phase 1.2 (P2 hotfix): the 2026-05-08 runtime diagnostic surfaced
 * `restore-drill FAILED — backup may not be restorable` without a way for
 * the operator to identify WHICH archive was corrupt. This sweep makes that
 * trivial.
 */
export async function verifyAllBackups(options: BackupOptions = {}): Promise<{
  ok: boolean;
  total: number;
  validCount: number;
  corruptCount: number;
  results: Array<{
    file: string;
    valid: boolean;
    sizeBytes: number;
    fileCount: number;
    checksum: { expected?: string; actual: string };
  }>;
}> {
  const listed = await listBackups(options);
  const results: Awaited<ReturnType<typeof verifyAllBackups>>['results'] = [];
  for (const entry of listed.backups) {
    const verified = await verifyBackup({
      file: entry.path,
      backupRoot: options.backupRoot,
      memphisRoot: options.memphisRoot,
    });
    results.push({
      file: verified.file,
      valid: verified.valid,
      sizeBytes: verified.size,
      fileCount: verified.fileCount,
      checksum: verified.checksum,
    });
  }
  const validCount = results.filter((r) => r.valid).length;
  const corruptCount = results.length - validCount;
  return {
    ok: corruptCount === 0,
    total: results.length,
    validCount,
    corruptCount,
    results,
  };
}

export async function verifyBackup(options: {
  file: string;
  backupRoot?: string;
  memphisRoot?: string;
}): Promise<{
  file: string;
  path: string;
  valid: boolean;
  checksum: { expected?: string; actual: string };
  fileCount: number;
  size: number;
}> {
  const backupRoot = getBackupsRoot(options);
  const backupPath = resolveBackupFile(options.file, backupRoot);
  const size = lstatSync(backupPath).size;
  const checksum = verifyChecksum(backupPath);

  let fileCount = 0;
  let valid = false;
  try {
    fileCount = readRecoveryArchive(backupPath, checksum.expected).length;
    valid = checksum.valid;
  } catch {
    /* malformed, unsafe or checksum-invalid */
  }
  return {
    file: basename(backupPath),
    path: backupPath,
    valid,
    checksum: { expected: checksum.expected, actual: checksum.actual },
    fileCount,
    size,
  };
}

export interface BackupDrillResult {
  verification: 'extracted-chain-sqlite';
  format: string;
  manifestVerified: boolean;
  chainsChecked: number;
  blocksChecked: number;
  databasesChecked: number;
  sqliteTablesChecked: number;
  indexesChecked: number;
  identityChecked: boolean;
  credentialRecovery: 'verified' | 'not-included' | 'not-verified';
  legacyTier2ReenrollmentRequired?: boolean;
  isolated: true;
  networkEgress: 'disabled';
  captureWindow?: { stable: boolean; changed: string[] } | null;
  watermarkCoverage?: 'full-chain-digest' | 'legacy-head-only' | 'none';
  credentialPackage?: {
    packageId: string;
    entriesDecrypted: number;
    identityMatched: true;
  } | null;
  verifiedAt: string;
}

export interface DrillBackupOptions {
  credentialPackageDir?: string;
  rawEnv?: NodeJS.ProcessEnv;
  requiredKeys?: string[];
  recordVerification?: boolean;
  /** Internal: caller already holds the backup-directory recovery lock. */
  lockHeld?: boolean;
}

async function withEvidenceLock<T>(
  archivePath: string,
  lockHeld: boolean | undefined,
  write: () => T | Promise<T>,
): Promise<T> {
  if (lockHeld) return write();
  const lock = await acquireRecoveryLock(dirname(archivePath));
  try {
    return await write();
  } finally {
    lock.release();
  }
}

function verifyRedactedEnvSecrets(root: string): void {
  const path = join(root, '.env-redacted');
  if (!existsSync(path)) return;
  const stat = lstatSync(path);
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw new Error('Backup drill refuses a non-regular redacted dotenv file');
  }
  for (const line of readFileSync(path, 'utf8').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const eq = line.indexOf('=');
    if (eq <= 0 || !safeConfigValue(line.slice(0, eq), line.slice(eq + 1))) {
      throw new Error('Backup drill refused unsafe dotenv field');
    }
  }
}

async function validateInStaging(path: string, expected: string | undefined, root: string) {
  const inspected = inspectRecoveryArchive(path, expected, root);
  verifyRedactedEnvSecrets(root);
  const { verifyChainIntegrity } = await import('../../storage/chain-adapter.js');
  const chains = join(root, 'chains');
  let blocks = 0;
  if (existsSync(chains)) {
    for (const dir of readdirSync(chains, { withFileTypes: true })) {
      if (!dir.isDirectory()) continue;
      const verified = await verifyChainIntegrity(dir.name, { MEMPHIS_DATA_DIR: root });
      if (!verified.ok) throw new Error('Chain verification failed');
      blocks += verified.blockCount;
    }
  }
  if (blocks !== inspected.results.blocksChecked) throw new Error('Chain reader coverage mismatch');
  return inspected;
}

/**
 * S4.4 isolated drill: extract into a private directory with network egress
 * disabled, verify archive safety and checksum, reject credential material in
 * a standard archive, validate the recovery manifest, chain hash links,
 * SQLite integrity (including WAL-backed snapshots), index readability, public
 * DID identity and optionally a paired protected credential package. Live
 * data paths are not modified; credential-package verification inside the
 * drill suppresses its security-audit write. The in-process network guard is
 * a scoped API guard, not an OS-level egress sandbox.
 */
export async function drillBackup(
  backupPath: string,
  options: DrillBackupOptions = {},
): Promise<BackupDrillResult> {
  let archiveSha256: string | null = null;
  const rawEnv = options.rawEnv ?? process.env;
  try {
    return await withNetworkEgressDisabled(async () => {
      const checksum = verifyChecksum(backupPath);
      archiveSha256 = checksum.actual;
      if (!checksum.valid) throw new Error('Backup drill rejected checksum-invalid archive');
      const root = mkdtempSync(join(tmpdir(), 'memphis-verified-drill-'));
      try {
        const { manifest, results } = await validateInStaging(backupPath, checksum.actual, root);
        const identity = manifest?.identity;
        let credentialDigest: string | undefined;
        const result: BackupDrillResult = {
          verification: 'extracted-chain-sqlite',
          format: manifest?.format ?? 'legacy-unclassified',
          manifestVerified: !!manifest,
          ...results,
          credentialRecovery: manifest ? 'not-included' : 'not-verified',
          isolated: true,
          networkEgress: 'disabled',
          captureWindow: manifest?.captureWindow ?? null,
          credentialPackage: null,
          verifiedAt: new Date().toISOString(),
        };
        if (options.credentialPackageDir) {
          if (!identity || !manifest || !result.blocksChecked || !result.databasesChecked) {
            throw new Error('Incomplete standard recovery set');
          }
          const restored = await restoreCredentialRecoveryPackage({
            targetDataDir: join(root, '.restored-credentials'),
            packageDir: options.credentialPackageDir,
            rawEnv,
            requiredKeys: options.requiredKeys,
            // Pure drill validation must not write the live security-audit log.
            suppressAudit: true,
          });
          const verified = restored.verification;
          credentialDigest = verified.manifestSha256;
          const paired = verified.manifest.pairedStandardArchive;
          if (!paired) {
            throw new Error('Credential package is not paired with a standard archive');
          }
          if (paired.file !== basename(backupPath) || paired.sha256 !== archiveSha256) {
            throw new Error('Credential package paired archive does not match this archive');
          }
          if (
            identity &&
            (identity.did !== verified.identity.did ||
              identity.publicKeyHex !== verified.identity.publicKeyHex)
          ) {
            throw new Error('Credential package identity does not match the archive DID');
          }
          result.credentialRecovery = 'verified';
          result.credentialPackage = {
            packageId: verified.packageId,
            entriesDecrypted: verified.entriesDecrypted,
            identityMatched: true,
          };
        }

        if (options.recordVerification) {
          await withEvidenceLock(backupPath, options.lockHeld, () => {
            writeVerificationSidecar(
              backupPath,
              {
                schemaVersion: 1,
                kind: 'backup-verification',
                archive: basename(backupPath),
                archiveSha256: checksum.actual,
                verifiedAt: result.verifiedAt,
                ok: true,
                format: manifest?.format ?? null,
                manifestVerified: result.manifestVerified,
                isolated: true,
                networkEgress: 'disabled',
                counts: {
                  chainsChecked: result.chainsChecked,
                  blocksChecked: result.blocksChecked,
                  databasesChecked: result.databasesChecked,
                  indexesChecked: result.indexesChecked,
                },
                identityChecked: result.identityChecked,
                credentialRecovery: result.credentialRecovery,
                legacyTier2ReenrollmentRequired: result.legacyTier2ReenrollmentRequired,
                credentialPackage: result.credentialPackage
                  ? {
                      packageId: result.credentialPackage.packageId,
                      manifestSha256: credentialDigest!,
                      entriesDecrypted: result.credentialPackage.entriesDecrypted,
                    }
                  : null,
                watermark: manifest?.watermark ?? undefined,
                watermarkCoverage: result.watermarkCoverage,
              },
              { pepper: rawEnv.MEMPHIS_VAULT_PEPPER },
            );
            if (result.credentialRecovery === 'verified' && options.credentialPackageDir) {
              writeRecoverySetSidecar(
                backupPath,
                buildRecoverySetManifest({
                  archivePath: backupPath,
                  archiveSha256: checksum.actual,
                  credentialPackageDir: options.credentialPackageDir,
                  credentialManifest: {
                    packageId: result.credentialPackage!.packageId,
                    manifestSha256: credentialDigest!,
                    entriesDecrypted: result.credentialPackage!.entriesDecrypted,
                  },
                  verifiedAt: result.verifiedAt,
                  legacyTier2ReenrollmentRequired: result.legacyTier2ReenrollmentRequired,
                }),
              );
            }
          });
        }
        return result;
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });
  } catch (error) {
    if (options.recordVerification && archiveSha256) {
      const failureArchiveSha256 = archiveSha256;
      try {
        await withEvidenceLock(backupPath, options.lockHeld, () => {
          // Failure evidence is separate; preserved verified good evidence is
          // never overwritten by a failed re-drill.
          writeVerificationFailureSidecar(
            backupPath,
            {
              schemaVersion: 1,
              kind: 'backup-verification',
              archive: basename(backupPath),
              archiveSha256: failureArchiveSha256,
              verifiedAt: new Date().toISOString(),
              ok: false,
              format: null,
              manifestVerified: false,
              isolated: true,
              networkEgress: 'disabled',
              counts: {
                chainsChecked: 0,
                blocksChecked: 0,
                databasesChecked: 0,
                indexesChecked: 0,
              },
              identityChecked: false,
              credentialRecovery: 'not-verified',
              credentialPackage: null,
              error: 'Backup drill failed',
            },
            { pepper: rawEnv.MEMPHIS_VAULT_PEPPER },
          );
        });
      } catch {
        // Diagnostic sidecar write must never mask the drill failure.
      }
    }
    throw error;
  }
}

/** Publish only an isolated generation; never swap files in an active runtime. */
function syncRecoveryTree(path: string): void {
  const stat = lstatSync(path);
  if (stat.isDirectory()) {
    for (const entry of readdirSync(path)) syncRecoveryTree(join(path, entry));
  } else if (!stat.isFile() || stat.nlink !== 1) {
    throw new Error('Restore staging contains an unsafe entry');
  }
  const fd = openSync(path, 'r');
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

function insideOrEqual(root: string, path: string): boolean {
  const offset = relative(root, path);
  return (
    offset === '' || (!isAbsolute(offset) && offset !== '..' && !offset.startsWith('..' + sep))
  );
}

/**
 * A configured location may not exist yet. Resolve the closest existing
 * ancestor and append the missing components after realpath. A dangling
 * symlink, invalid ancestor, inaccessible path or non-ENOENT error is
 * ambiguous and must never be treated as an unused installation path.
 */
function potentialCanonicalPath(path: string): string {
  let current = resolve(path);
  const suffix: string[] = [];
  for (;;) {
    try {
      const canonical = realpathSync(current);
      if (suffix.length > 0 && !lstatSync(canonical).isDirectory()) {
        throw new Error('Configured installation ancestor is not a directory');
      }
      return resolve(canonical, ...suffix);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        throw new Error('Restore refused: configured installation path cannot be resolved safely');
      }
    }
    try {
      if (lstatSync(current, { throwIfNoEntry: false })) {
        throw new Error('Restore refused: configured installation path has an unresolved alias');
      }
    } catch {
      throw new Error('Restore refused: configured installation path cannot be resolved safely');
    }
    const parent = dirname(current);
    if (parent === current) {
      throw new Error('Restore refused: configured installation path cannot be resolved safely');
    }
    suffix.unshift(basename(current));
    current = parent;
  }
}

/**
 * Reject a writable ancestor that could let another account rename our
 * otherwise-private parent. Root and the executing UID remain trusted.
 * Sticky directories such as system /tmp are safe only when their owner and
 * the child on the path are trusted (checked across the complete chain).
 * This is not a same-UID/root, hostile mount or arbitrary ACL race guarantee.
 */
function assertTrustedRecoveryAncestry(parent: string): void {
  const uid = process.getuid?.();
  for (let dir = parent; ; dir = dirname(dir)) {
    const stat = lstatSync(dir);
    if (
      !stat.isDirectory() ||
      (uid !== undefined && stat.uid !== uid && stat.uid !== 0) ||
      ((stat.mode & 0o022) !== 0 && (stat.mode & 0o1000) === 0)
    ) {
      throw new Error(
        'Restore refused: recovery parent has an unsafe writable or untrusted ancestor',
      );
    }
    if (dirname(dir) === dir) break;
  }
}

function overlapsReservedPath(target: string, reserved: string): boolean {
  const lexical = resolve(reserved);
  const canonical = potentialCanonicalPath(lexical);
  return [lexical, canonical].some(
    (path) => insideOrEqual(path, target) || insideOrEqual(target, path),
  );
}

/**
 * SQLite opens relative paths in its process cwd; the installed service runs
 * from the discovered install root. Reserve both namespaces if relative,
 * plus SQLite's transient companions for the lexical and canonical DB paths.
 * Keep the exported resolveRuntimeDatabasePath API unchanged.
 */
function reservedRuntimeSqlitePaths(): string[] {
  const configured = process.env.DATABASE_URL?.trim();
  const url = configured || envSchema.shape.DATABASE_URL.parse(undefined);
  const primary = resolveRuntimeDatabasePath({ ...process.env, DATABASE_URL: url });
  if (!primary) return [];
  const bases = new Set([primary]);
  const relativePath = url.slice('file:'.length).trim();
  if (!isAbsolute(relativePath)) {
    try {
      bases.add(resolve(resolveInstallRoot({ rawEnv: process.env }), relativePath));
    } catch {
      // No distinct install root discovered; the cwd resolution is still
      // authoritative for the local process, as in resolveDotEnvPath.
    }
  }
  const names = new Set<string>();
  for (const base of bases) {
    for (const path of [base, potentialCanonicalPath(base)]) {
      for (const suffix of ['', '-wal', '-shm', '-journal']) names.add(path + suffix);
    }
  }
  return [...names];
}

function assertFreshRecoveryTarget(target: string): void {
  const parent = dirname(target);
  const stat = lstatSync(parent);
  // A private, real, owned parent and trusted ancestry prevent cross-user
  // pathname substitution through an ordinary writable ancestor. Active
  // mount/alias changes by a trusted administrator or same UID are outside
  // this restricted isolation guarantee.
  if (
    !stat.isDirectory() ||
    realpathSync(parent) !== parent ||
    (stat.mode & 0o022) !== 0 ||
    (process.getuid && stat.uid !== process.getuid())
  ) {
    throw new Error('Restore requires an existing owner-controlled, non-symlink parent directory');
  }
  assertTrustedRecoveryAncestry(parent);
  if (lstatSync(target, { throwIfNoEntry: false })) {
    throw new Error(
      'Restore refused: recovery target already exists; choose a fresh --into directory',
    );
  }
  if (overlapsReservedPath(target, getDataDir())) {
    throw new Error('Restore refused: recovery target overlaps the active Memphis data directory');
  }
  // The target may be absent today but reserved by the installation. Use
  // the same path resolvers as the runtime, including relative/legacy vault
  // paths, and compare both the lexical and alias-resolved namespaces.
  const reservedPaths = [
    resolveDotEnvPath(),
    ...reservedRuntimeSqlitePaths(),
    resolveVaultPath('vault-state.json', process.env),
    resolveVaultPath('vault-entries.json', process.env),
  ];
  for (const path of reservedPaths) {
    if (overlapsReservedPath(target, path)) {
      throw new Error('Restore refused: recovery target overlaps a configured installation file');
    }
  }
}

export async function restoreBackup(options: RestoreOptions): Promise<{
  ok: true;
  restoredAt: string;
  backupPath: string;
  restoredPath: string;
  restoredSize: number;
  fileCount: number;
  runtimeDatabasePath: string | null;
  preRestoreBackup: null;
  isolated: true;
}> {
  if (options.pepperRestore !== undefined) {
    throw new Error(
      'Restore refused: --pepper-restore is unsupported for standard archives; recover credentials separately',
    );
  }
  const requested = options.into;
  if (!requested) {
    throw new Error(
      'In-place restore is disabled until runtime exclusion and crash recovery are implemented; specify --into <fresh-directory>',
    );
  }
  const target = resolve(requested);
  assertFreshRecoveryTarget(target);
  const backupRoot = resolve(options.backupRoot ?? join(getMemphisRoot(), 'backups'));
  const backupPath = resolveBackupFile(options.file, backupRoot);
  const check = await verifyBackup({ file: backupPath, backupRoot });
  if (!check.valid) {
    throw new Error(`Checksum verification failed for ${basename(backupPath)}`);
  }

  // The target namespace is not created until full extraction and validation.
  // Staging is on the target filesystem, not global TMPDIR. No live SQLite,
  // dotenv, vault, operator configuration, archive or backup log is written.
  const parent = dirname(target);
  const stagedRoot = mkdtempSync(join(parent, '.memphis-recovery-partial-'));
  let reserved = false;
  let published = false;
  let runtimeDatabasePath: string | null = null;
  const restoredPath = join(target, 'data');
  try {
    const { databases } = await withNetworkEgressDisabled(() =>
      validateInStaging(backupPath, check.checksum.actual, stagedRoot),
    );
    for (const db of databases) {
      // The archive placement manifest is not authority over installation
      // DATABASE_URL. All recovered databases remain beneath the isolated root.
      const offset = db.archivePath;
      const dest = join(stagedRoot, offset);
      if (
        !insideOrEqual(stagedRoot, dest) ||
        dest === stagedRoot ||
        lstatSync(dest, { throwIfNoEntry: false })
      ) {
        throw new Error('Conflicting or unsafe recovered database destination');
      }
      mkdirSync(dirname(dest), { recursive: true, mode: 0o700 });
      renameSync(join(stagedRoot, db.stagedPath), dest);
      if (db.role === 'runtime') runtimeDatabasePath = join(restoredPath, offset);
    }
    for (const meta of [DATABASE_PLACEMENT_MANIFEST, RECOVERY_MANIFEST_FILENAME]) {
      rmSync(join(stagedRoot, meta), { force: true });
    }
    // .env-redacted stays inert; do not merge it into any installation.
    // Sync complete private bytes before reserving/publicizing the container.
    syncRecoveryTree(stagedRoot);
    assertFreshRecoveryTarget(target);
    mkdirSync(target, { mode: 0o700 }); // exclusive: never replace an existing target
    reserved = true;
    const fd = openSync(parent, 'r');
    try {
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    // One publication rename: either no data tree, or the complete isolated
    // generation. A killed process may leave an empty container/partial but
    // can never leave live state mixed or delete pre-existing data.
    renameSync(stagedRoot, restoredPath);
    published = true;
    for (const dir of [target, parent]) {
      const fd = openSync(dir, 'r');
      try {
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
    }
    return {
      ok: true,
      restoredAt: new Date().toISOString(),
      backupPath,
      restoredPath,
      restoredSize: check.size,
      fileCount: check.fileCount,
      runtimeDatabasePath,
      preRestoreBackup: null,
      isolated: true,
    };
  } finally {
    if (!published) {
      rmSync(stagedRoot, { recursive: true, force: true });
      // Never recursively delete a reserved target; another local writer may
      // have created content. At most remove our still-empty reservation.
      if (reserved) {
        try {
          rmdirSync(target);
        } catch {
          /* leave ambiguous reservation intact */
        }
      }
    }
    // If publication happened but directory fsync failed, preserve the
    // isolated output for inspection rather than claiming success or deleting it.
  }
}

export async function cleanBackups(
  options: BackupOptions & {
    keep?: number;
    dryRun?: boolean;
    /** Internal hook: deterministic point between retention planning and removal. */
    onBeforeRemove?: (file: string) => void;
  } = {},
): Promise<{
  removed: string[];
  wouldRemove: string[];
  kept: number;
  protected: string[];
  cleanupErrors?: Array<{ file: string; stage: 'archive' | 'sidecar' }>;
}> {
  const backupRoot = getBackupsRoot(options);
  const keep = options.keep ?? 7;
  if (!Number.isSafeInteger(keep) || keep < 0) throw new Error('Invalid backup retention');
  mkdirSync(backupRoot, { recursive: true, mode: 0o700 });
  const recoveryLock = await acquireRecoveryLock(backupRoot);
  try {
    const pepper = (process.env.MEMPHIS_VAULT_PEPPER ?? '').trim();
    const selectionOptions = pepper.length >= 12 ? { pepper } : {};
    // When a tag is supplied, retention is scoped to that backup class.
    // This prevents an automated scheduled cleaner from deleting manual,
    // release, or pre-repair recovery points.
    const scope = options.tag ? normalizeTag(options.tag) : undefined;
    const candidates = getBackupArchives(backupRoot, scope).filter((entry) =>
      backupClass(entry.file),
    );
    const { protectedFiles, canRemove, canRemoveSidecar } = planBackupRetention(
      candidates,
      selectionOptions,
    );
    const toRemove = candidates.slice(keep).filter((archive) => !protectedFiles.has(archive.file));
    const protectedInScope = new Set(
      candidates
        .filter((archive) => protectedFiles.has(archive.file))
        .map((archive) => archive.file),
    );

    if (options.dryRun) {
      return {
        removed: [],
        wouldRemove: toRemove.map((a) => a.file),
        kept: candidates.length - toRemove.length,
        protected: [...protectedInScope],
      };
    }

    const removed: string[] = [];
    const cleanupErrors: Array<{ file: string; stage: 'archive' | 'sidecar' }> = [];
    for (const item of toRemove) {
      options.onBeforeRemove?.(item.file);
      if (!canRemove(item.file)) {
        protectedInScope.add(item.file);
        continue;
      }
      try {
        unlinkSync(item.path);
        removed.push(item.file);
      } catch {
        cleanupErrors.push({ file: item.file, stage: 'archive' });
        continue; // Preserve verification evidence if archive deletion failed.
      }
      for (const sidecar of [
        item.checksumPath,
        manifestSidecarPath(item.path),
        verificationSidecarPath(item.path),
        verificationFailureSidecarPath(item.path),
      ]) {
        try {
          if (sidecar && canRemoveSidecar(item.file, sidecar)) unlinkSync(sidecar);
        } catch {
          cleanupErrors.push({ file: item.file, stage: 'sidecar' });
        }
      }
    }
    syncRecoveryDirectory(backupRoot);

    const manifest = loadManifest(backupRoot);
    const removedFiles = new Set(removed);
    manifest.backups = manifest.backups.filter((entry) => !removedFiles.has(entry.file));
    saveManifest(backupRoot, manifest);

    return {
      removed,
      wouldRemove: toRemove.map((a) => a.file),
      kept: candidates.length - removed.length,
      protected: [...protectedInScope],
      ...(cleanupErrors.length ? { cleanupErrors } : {}),
    };
  } finally {
    recoveryLock.release();
  }
}

export async function handleBackupCommand(context: CliContext): Promise<boolean> {
  const { args } = context;
  if (args.command !== 'backup') return false;

  const explicitSubcommand = args.subcommand?.toLowerCase();
  const subcommand =
    explicitSubcommand &&
    [
      'create',
      'list',
      'verify',
      'restore',
      'clean',
      'export-credentials',
      'verify-credentials',
      'drill',
    ].includes(explicitSubcommand)
      ? explicitSubcommand
      : args.list
        ? 'list'
        : args.clean
          ? 'clean'
          : args.restore
            ? 'restore'
            : explicitSubcommand
              ? explicitSubcommand
              : 'create';

  if (subcommand === 'create') {
    const created = await createBackup({ tag: args.tag });
    print(
      {
        ok: true,
        mode: 'create',
        id: created.file,
        ...created,
        summary: `Created ${created.file} (${humanSize(created.size)}, files: ${created.fileCount})`,
      },
      args.json,
    );
    return true;
  }

  if (subcommand === 'list') {
    const listed = await listBackups();
    const enriched = listed.backups.map((b) => ({
      ...b,
      sizeHuman: humanSize(b.size),
      staleLabel: b.stale ? chalk.yellow('STALE') : 'fresh',
    }));
    if (args.verify) {
      // P2 hotfix: integrity sweep across every archive. Exit non-zero when
      // any archive is corrupt so cron-based backup-watch scripts can alert.
      const sweep = await verifyAllBackups();
      const merged = enriched.map((b) => {
        const v = sweep.results.find((r) => r.file === b.file);
        return { ...b, integrity: v?.valid ?? null };
      });
      print(
        {
          ok: sweep.ok,
          mode: 'list-verify',
          backups: merged,
          summary: {
            total: sweep.total,
            valid: sweep.validCount,
            corrupt: sweep.corruptCount,
          },
          totalSize: listed.totalSize,
          totalSizeHuman: humanSize(listed.totalSize),
        },
        args.json,
      );
      if (!sweep.ok) {
        // Surface the corruption to shell scripts.
        process.exitCode = 1;
      }
      return true;
    }
    print(
      {
        ok: true,
        mode: 'list',
        backups: enriched,
        totalSize: listed.totalSize,
        totalSizeHuman: humanSize(listed.totalSize),
      },
      args.json,
    );
    return true;
  }

  if (subcommand === 'verify') {
    const file = args.target ?? args.id;
    if (!file) throw new Error('Usage: memphis backup verify <file>');
    const verified = await verifyBackup({ file });
    print(
      { ok: verified.valid, mode: 'verify', ...verified, sizeHuman: humanSize(verified.size) },
      args.json,
    );
    // Exit code is the contract shell callers gate on. `scripts/backup-to-usb.sh`
    // does `if ! memphis backup verify "$latest"; then refuse to copy`. Before
    // this, verify printed `valid: false` and still exited 0, so the USB copy
    // gate could never fire and a genuinely corrupt archive would have been
    // copied anyway (observed 2026-10-08: rc=0 on a 100 KB /dev/urandom file).
    // `memphis backup list --verify` already set exitCode 1 the same way.
    if (!verified.valid) {
      process.exitCode = 1;
    }
    return true;
  }

  if (subcommand === 'restore') {
    const file = args.target ?? args.restore;
    if (!file) {
      throw new Error('Usage: memphis backup restore <file> --into <fresh-directory> [--yes]');
    }
    if (!args.into)
      throw new Error('In-place restore is disabled; specify --into <fresh-directory>');
    // Recovery remains operator-gated even though its output is isolated.
    if (!(await requireOperatorAuth())) {
      throw new Error('Operator authentication failed.');
    }
    const confirmed = args.yes ? true : await askRestoreConfirmation(file);
    if (!confirmed) {
      print({ ok: false, mode: 'restore', aborted: true }, args.json);
      return true;
    }
    const restored = await restoreBackup({
      file,
      confirm: true,
      into: args.into,
      pepperRestore: args.pepperRestore,
    });
    print({ ...restored, mode: 'restore' }, args.json);
    return true;
  }

  if (subcommand === 'clean') {
    // S5-1: gate clean — deletes archives that are the only path back
    // from a botched restore.
    if (!(await requireOperatorAuth())) {
      throw new Error('Operator authentication failed.');
    }
    const cleaned = await cleanBackups({ keep: args.keep, dryRun: args.dryRun, tag: args.tag });
    const ok = !cleaned.cleanupErrors?.length;
    print({ ok, mode: 'clean', ...cleaned }, args.json);
    if (!ok) process.exitCode = 1;
    return true;
  }

  if (subcommand === 'export-credentials') {
    // Exporting protected credential material is an explicit maintenance
    // operation and stays operator-gated like restore/clean.
    if (!(await requireOperatorAuth())) {
      throw new Error('Operator authentication failed.');
    }
    const outDir = args.target ?? args.out;
    if (!outDir) {
      throw new Error('Usage: memphis backup export-credentials <dir> [--archive <file>]');
    }
    let archivePath: string | undefined;
    if (args.archive) {
      archivePath = existsSync(args.archive)
        ? resolve(args.archive)
        : resolveBackupFile(args.archive, getBackupsRoot());
    }
    const created = await createCredentialRecoveryPackage({ outDir, archivePath });
    print(
      {
        ok: true,
        mode: 'export-credentials',
        packageDir: created.packageDir,
        packageId: created.packageId,
        format: created.manifest.format,
        files: created.manifest.files.length,
        entriesChecked: created.verification.entriesChecked,
        entriesDecrypted: created.verification.entriesDecrypted,
        identity: created.verification.identity,
        requiresExternalKeyMaterial: created.manifest.requiresExternalKeyMaterial,
        pairedArchive: created.manifest.pairedStandardArchive,
        summary: `Credential recovery package ${created.packageId} verified; external key material is required and not included.`,
      },
      args.json,
    );
    return true;
  }

  if (subcommand === 'verify-credentials') {
    const packageDir = args.target ?? args.file ?? args.out;
    if (!packageDir) {
      throw new Error('Usage: memphis backup verify-credentials <dir>');
    }
    try {
      const verified = await verifyCredentialRecoveryPackage({ packageDir });
      print(
        {
          ok: true,
          mode: 'verify-credentials',
          format: verified.format,
          packageId: verified.packageId,
          filesVerified: verified.filesVerified,
          entriesChecked: verified.entriesChecked,
          entriesDecrypted: verified.entriesDecrypted,
          identity: verified.identity,
          verifiedAt: verified.verifiedAt,
          summary: `Credential recovery package ${verified.packageId} verified (${verified.entriesDecrypted} entries decrypted, identity matched).`,
        },
        args.json,
      );
    } catch (error) {
      const code =
        error && typeof error === 'object' && 'code' in error
          ? String((error as { code?: unknown }).code)
          : 'CREDENTIAL_PACKAGE_INVALID';
      const message = 'Credential package verification failed';
      print({ ok: false, mode: 'verify-credentials', code, error: message }, args.json);
      process.exitCode = 1;
    }
    return true;
  }

  if (subcommand === 'drill') {
    const file = args.target ?? args.file;
    if (!file) {
      throw new Error('Usage: memphis backup drill <file> [--credential-package <dir>]');
    }
    const resolved = existsSync(file) ? resolve(file) : resolveBackupFile(file, getBackupsRoot());
    try {
      const result = await drillBackup(resolved, {
        credentialPackageDir: args.credentialPackage,
        recordVerification: true,
      });
      print(
        {
          ok: true,
          mode: 'drill',
          archive: basename(resolved),
          ...result,
        },
        args.json,
      );
    } catch {
      print(
        {
          ok: false,
          mode: 'drill',
          error: 'Backup drill failed',
        },
        args.json,
      );
      process.exitCode = 1;
    }
    return true;
  }

  throw new Error(`Unknown backup subcommand: ${subcommand}`);
}
