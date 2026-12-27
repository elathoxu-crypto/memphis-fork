// The CLI, isolated drill and standalone runner must interpret exactly the same bytes.
import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';
import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  readdirSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { URL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { gunzipSync } from 'node:zlib';

import Database from 'better-sqlite3';
import { list } from 'tar';

import { DATABASE_PLACEMENT_MANIFEST, STAGED_PREFIX } from './backup-db-snapshot.mjs';
import {
  SOUL_POLICY_ARCHIVE_PATH,
  isReservedSoulPolicyPath,
  isSoulManifestPath,
  materializeRecoverySoulPolicy,
  stageRecoverySoulPolicy,
  validateSoulPolicyMember,
} from './recovery-soul-policy.mjs';
import {
  RECOVERY_MANIFEST_FILENAME,
  buildStandardRecoveryManifest,
  captureRecoveryWatermark,
  isCredentialArchivePath,
  parseStandardRecoveryManifest,
} from './recovery-format.mjs';

const sha = (data) => createHash('sha256').update(data).digest('hex');
const MAX_ARCHIVE_BYTES = 1024 ** 3;

// Bounded, no-follow reads: a pathname swapped for a link or FIFO fails
// closed instead of blocking, following or allocating without limit. Data is
// read from the opened descriptor and a size change during read is rejected.
function boundedRead(path, limit, message = 'Unsafe recovery file') {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size < 0 || stat.size > limit) {
      throw new Error(message);
    }
    const buffer = Buffer.allocUnsafe(stat.size + 1);
    let total = 0;
    while (total < buffer.length) {
      const count = readSync(fd, buffer, total, buffer.length - total, null);
      if (count === 0) break;
      total += count;
    }
    if (total !== stat.size) throw new Error('Recovery file changed while reading');
    return buffer.subarray(0, total);
  } finally {
    closeSync(fd);
  }
}

function boundedDigest(path, limit, message = 'Unsafe recovery file') {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size < 0 || stat.size > limit) {
      throw new Error(message);
    }
    const hash = createHash('sha256');
    const chunk = Buffer.allocUnsafe(1024 * 1024);
    let total = 0;
    for (;;) {
      const count = readSync(fd, chunk, 0, chunk.length, null);
      if (count === 0) break;
      total += count;
      if (total > stat.size) throw new Error('Recovery file changed while reading');
      hash.update(chunk.subarray(0, count));
    }
    if (total !== stat.size) throw new Error('Recovery file changed while reading');
    return { bytes: total, sha256: hash.digest('hex') };
  } finally {
    closeSync(fd);
  }
}
const patterns = JSON.parse(
  readFileSync(new URL('./backup-exclude-policy.json', import.meta.url), 'utf8'),
).excludePatterns.map((pattern) => {
  const glob = pattern.slice('--exclude='.length);
  return new RegExp(
    '^' +
      glob
        .replace(/[.+^${}()|[\]\\]/g, '\\$&')
        .replace(/\*/g, '.*')
        .replace(/\?/g, '.') +
      '$',
  );
});

function safePath(path, directory = false) {
  if (typeof path !== 'string' || /[\\:\p{Cc}]/u.test(path)) throw new Error('Unsafe archive path');
  if (directory && (path === '.' || path === './')) return '';
  const name = path.replace(/^\.\//, '').replace(directory ? /\/$/ : /$^/, '');
  const parts = name.split('/');
  if (
    parts.length > 100 ||
    parts.some((part) => !part || part === '.' || part === '..') ||
    parts[0] === 'backups' ||
    isCredentialArchivePath(name) ||
    parts.some((part) => part.endsWith('.transactions'))
  ) {
    throw new Error('Unsafe or protected archive path');
  }
  return name;
}

// Ignore archive ownership, modes and timestamps. No archive member can create
// a link, alias a prior name or overwrite an existing file in private staging.
export function readRecoveryArchive(path, expected, root) {
  const bytes = boundedRead(path, MAX_ARCHIVE_BYTES, 'Invalid archive file or size');
  if (!expected || sha(bytes) !== expected) throw new Error('Backup checksum mismatch');
  const raw = gunzipSync(bytes, { maxOutputLength: 1024 ** 3 });
  const entries = new Set();
  const files = [];
  let manifestBytes = null;
  function add(name, directory, data) {
    const normalized = safePath(name, directory);
    if (entries.has(normalized) || entries.size >= 250000)
      throw new Error('Duplicate or excessive archive members');
    entries.add(normalized);
    if (!normalized) return;
    validateSoulPolicyMember(normalized, directory, data);
    if (
      (normalized === SOUL_POLICY_ARCHIVE_PATH && entries.has('config/soul-manifest.json')) ||
      (normalized === 'config/soul-manifest.json' && entries.has(SOUL_POLICY_ARCHIVE_PATH))
    ) {
      throw new Error('Conflicting standard recovery soul policy');
    }
    if (!directory) {
      files.push({ path: normalized, bytes: data.length, sha256: sha(data) });
      if (normalized === RECOVERY_MANIFEST_FILENAME) manifestBytes = data;
    }
    if (!root) return;
    const target = join(root, normalized);
    mkdirSync(directory ? target : dirname(target), { recursive: true, mode: 0o700 });
    if (!directory) writeFileSync(target, data, { flag: 'wx', mode: 0o600 });
  }
  if (raw[0] === 123) {
    const fallback = JSON.parse(raw.toString('utf8'));
    if (fallback.format !== 'memphis-backup-v1' || !Array.isArray(fallback.entries))
      throw new Error('Invalid fallback archive');
    for (const entry of fallback.entries) {
      if (entry.kind === 'dir') add(entry.path, true);
      else if (entry.kind === 'file' && typeof entry.contentBase64 === 'string') {
        const data = Buffer.from(entry.contentBase64, 'base64');
        if (data.toString('base64') !== entry.contentBase64)
          throw new Error('Invalid fallback encoding');
        add(entry.path, false, data);
      } else throw new Error('Invalid fallback entry');
    }
  } else {
    let count = 0;
    const parser = list({
      sync: true,
      strict: true,
      onReadEntry(entry) {
        if (!['File', 'OldFile', 'Directory'].includes(entry.type) || entry.linkpath) {
          throw new Error('Backup drill refuses links and special files');
        }
        const chunks = [];
        count++;
        entry.on('data', (chunk) => chunks.push(chunk));
        entry.on('end', () => {
          const data = Buffer.concat(chunks);
          if (data.length !== entry.size) throw new Error('Truncated archive member');
          add(entry.path, entry.type === 'Directory', data);
        });
      },
    });
    parser.on('ignoredEntry', () => {
      throw new Error('Unsupported archive entry');
    });
    parser.end(raw);
    if (
      count !== entries.size ||
      raw.length % 512 !== 0 ||
      !raw.subarray(-1024).equals(Buffer.alloc(1024))
    ) {
      throw new Error('Incomplete archive');
    }
  }
  if (!entries.size) throw new Error('Empty archive');
  // Alias materialization is a new archive feature, not a legacy fallback.
  // Even the checksum/list-only path must refuse an unmarked alias before
  // any caller can treat its bytes as a valid standard archive.
  if (entries.has(SOUL_POLICY_ARCHIVE_PATH)) {
    if (!manifestBytes) throw new Error('Missing standard recovery soul policy placement');
    const policyManifest = parseStandardRecoveryManifest(manifestBytes.toString('utf8'));
    if (
      !policyManifest.soulPolicyPlacement ||
      !policyManifest.files.some((file) => file.path === SOUL_POLICY_ARCHIVE_PATH)
    ) {
      throw new Error('Missing standard recovery soul policy placement');
    }
  }
  return files.sort(byPath);
}

function byPath(a, b) {
  return a.path < b.path ? -1 : a.path > b.path ? 1 : 0;
}

function evidence(file, path) {
  const digest = boundedDigest(file, MAX_ARCHIVE_BYTES, 'Refusing non-private source file type');
  return { path, bytes: digest.bytes, sha256: digest.sha256 };
}

function inspectDatabase(file) {
  const db = new Database(file, { readonly: true, fileMustExist: true });
  try {
    db.pragma('trusted_schema = OFF');
    const check = db.pragma('integrity_check');
    if (check.length !== 1 || check[0].integrity_check !== 'ok')
      throw new Error('SQLite integrity failed');
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all();
    return { count: tables.length, policy: tables.some((row) => row.name === 'tool_permissions') };
  } finally {
    db.close();
  }
}

function identity(root) {
  const path = join(root, 'did.json');
  if (!existsSync(path)) return null;
  const doc = JSON.parse(boundedRead(path, 65536, 'Invalid public DID').toString('utf8'));
  if (
    doc.schemaVersion !== 1 ||
    doc.algorithm !== 'ed25519' ||
    !/^[a-f0-9]{64}$/.test(doc.publicKeyHex) ||
    doc.did !== 'did:key:ed25519:' + doc.publicKeyHex ||
    (doc.createdAt !== undefined && !Number.isFinite(Date.parse(doc.createdAt)))
  ) {
    throw new Error('Invalid public DID');
  }
  return { did: doc.did, publicKeyHex: doc.publicKeyHex, algorithm: doc.algorithm };
}

// Inventory is calculated from independent inputs before tar runs. A dropped
// member, stale sidecar, duplicate destination or mixed snapshot fails the drill.
export function sourceManifest(root, archiveFile, snapshot, watermark, extraDir) {
  stageRecoverySoulPolicy(root, extraDir);
  const files = [];
  function walk(dir, prefix) {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = prefix + entry.name;
      if (
        snapshot.excludedPaths.includes(path) ||
        patterns.some((pattern) => pattern.test('./' + path) || pattern.test(entry.name))
      )
        continue;
      // Case variants not caught by the portable tar globs fail closed
      // before tar; reserved aliases are generated only in private staging.
      if (isSoulManifestPath(path) || isReservedSoulPolicyPath(path)) {
        throw new Error('Unexpected soul policy source path');
      }
      safePath(path, entry.isDirectory());
      if (entry.isDirectory()) walk(join(dir, entry.name), path + '/');
      else files.push(evidence(join(dir, entry.name), path));
    }
  }
  walk(root, '');
  for (const dir of [snapshot.snapshotDir, extraDir]) {
    for (const name of readdirSync(dir)) files.push(evidence(join(dir, name), name));
  }
  const runtime = snapshot.snapshotted.find((item) => item.role === 'runtime');
  const hasToolPolicy =
    runtime && inspectDatabase(join(snapshot.snapshotDir, runtime.stagedPath)).policy;
  const caseIndex = snapshot.snapshotted.find((item) => item.archivePath === 'case-index.sqlite');
  const snapshotWatermark = JSON.parse(JSON.stringify(watermark));
  if (caseIndex) {
    snapshotWatermark.projections.caseIndex = {
      ...files.find((file) => file.path === caseIndex.stagedPath),
      path: 'case-index.sqlite',
    };
  }
  return buildStandardRecoveryManifest({
    archiveFile,
    identity: identity(root),
    databaseSnapshots: snapshot.snapshotted,
    watermark: snapshotWatermark,
    files: files.sort(byPath),
    hasToolPolicy,
  });
}

function databasePlacements(root, files, manifest) {
  const placementFile = join(root, DATABASE_PLACEMENT_MANIFEST);
  const staged = files.filter((file) => file.path.startsWith(STAGED_PREFIX));
  const result = [];
  const destinations = new Set();
  if (existsSync(placementFile)) {
    const doc = JSON.parse(
      boundedRead(placementFile, 4 * 1024 * 1024, 'Invalid database placement format').toString(
        'utf8',
      ),
    );
    const v1 = doc.format === 'memphis-db-placement-v1';
    if (
      (!v1 && doc.format !== 'memphis-db-placement-v2') ||
      (v1 && manifest) ||
      !doc.placements ||
      typeof doc.placements !== 'object' ||
      Array.isArray(doc.placements)
    ) {
      throw new Error('Invalid database placement format');
    }
    for (const [name, item] of Object.entries(doc.placements)) {
      const file = staged.find((entry) => entry.path === name);
      const role = v1 ? 'data-dir' : item.role;
      const path = safePath(v1 ? item : item.path);
      if (
        !file ||
        name.includes('/') ||
        !['runtime', 'data-dir'].includes(role) ||
        (role === 'runtime'
          ? !/^runtime\/[^/]+$/.test(path)
          : !/^(?:data\/|state\/)?[^/]+\.(db|sqlite|sqlite3)$/.test(path)) ||
        (role === 'runtime' && result.some((row) => row.role === role)) ||
        destinations.has(path) ||
        path.startsWith(STAGED_PREFIX) ||
        (!v1 && existsSync(join(root, path))) ||
        ['-wal', '-shm', '-journal'].some((s) => existsSync(join(root, path + s)))
      ) {
        throw new Error('Unsafe or conflicting database placement');
      }
      if (
        v1 &&
        existsSync(join(root, path)) &&
        boundedDigest(join(root, path), MAX_ARCHIVE_BYTES).sha256 !== file.sha256
      ) {
        throw new Error('Conflicting legacy database copies');
      }
      destinations.add(path);
      result.push({ stagedPath: name, archivePath: path, role, bytes: file.bytes });
    }
  }
  if (
    result.length !== staged.length ||
    (manifest && !isDeepStrictEqual(manifest.databases, result))
  ) {
    throw new Error('Missing or inconsistent database placement');
  }
  return result;
}

function sorted(value) {
  if (Array.isArray(value)) return value.map(sorted);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(
    Object.entries(value)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([k, v]) => [k, sorted(v)]),
  );
}

// Mirrors chain-adapter's canonical and legacy stored formats for plain Node.
// The CLI additionally runs the runtime reader against the extracted chains.
function checkChains(root, files) {
  const chains = new Map();
  for (const { path } of files) {
    if (!path.startsWith('chains/') || !path.endsWith('.json')) continue;
    const match =
      /^chains\/([a-zA-Z0-9_-]{1,64})(?:\.backup-(?:\d+|\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d-\d{3}Z))?\/(\d+)\.json$/.exec(
        path,
      );
    if (!match) throw new Error('Invalid chain block path');
    const directory = dirname(path);
    if (!chains.has(directory)) chains.set(directory, []);
    chains.get(directory).push({ path, chain: match[1], index: Number(match[2]) });
  }
  let blocks = 0;
  for (const entries of chains.values()) {
    let previous;
    for (const entry of entries.sort((a, b) => a.index - b.index)) {
      const block = JSON.parse(
        boundedRead(join(root, entry.path), 16 * 1024 * 1024, 'Invalid chain block file').toString(
          'utf8',
        ),
      );
      const { chain, index, prev_hash, timestamp, data, hash } = block;
      if (
        chain !== entry.chain ||
        !Number.isSafeInteger(index) ||
        index !== entry.index ||
        typeof timestamp !== 'string' ||
        !Number.isFinite(Date.parse(timestamp)) ||
        !data ||
        typeof data.type !== 'string' ||
        typeof data.content !== 'string' ||
        (data.tags !== undefined &&
          (!Array.isArray(data.tags) || !data.tags.every((tag) => typeof tag === 'string'))) ||
        (previous
          ? previous.index + 1 !== index || previous.hash !== prev_hash
          : ![0, 1].includes(index) ||
            (prev_hash !== '0'.repeat(64) && !(index === 1 && prev_hash === '')))
      ) {
        throw new Error('Chain sequence or block structure invalid');
      }
      const canonical = { type: data.type, content: data.content, tags: data.tags ?? [] };
      if (
        ![canonical, data].some(
          (payload) =>
            sha(JSON.stringify(sorted({ index, chain, prev_hash, timestamp, data: payload }))) ===
            hash,
        )
      ) {
        throw new Error('Chain hash mismatch');
      }
      previous = block;
      blocks++;
    }
  }
  return { chainsChecked: chains.size, blocksChecked: blocks };
}

function checkIndex(path, raw) {
  if (path.startsWith('embeddings/')) {
    const obj = JSON.parse(raw);
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) throw new Error('Invalid index');
    return;
  }
  const lines = raw.trim().split(/\r?\n/);
  let header;
  try {
    header = JSON.parse(raw);
  } catch {
    header = JSON.parse(lines[0]);
  }
  const docs = header.version === 2 ? lines.slice(1).map((line) => JSON.parse(line)) : header.docs;
  if (
    ![1, 2].includes(header.version) ||
    !Number.isSafeInteger(header.dim) ||
    header.dim < 1 ||
    !Array.isArray(docs) ||
    (header.version === 2 && 'docs' in header)
  )
    throw new Error('Invalid embedding index header');
  const ids = new Set();
  for (const doc of docs) {
    if (
      !doc.id ||
      typeof doc.id !== 'string' ||
      ids.has(doc.id) ||
      typeof doc.text !== 'string' ||
      !Array.isArray(doc.vector) ||
      doc.vector.length !== header.dim ||
      !doc.vector.every(Number.isFinite)
    ) {
      throw new Error('Invalid embedding index document');
    }
    ids.add(doc.id);
  }
}

export function inspectRecoveryArchive(archive, expected, root) {
  const files = readRecoveryArchive(archive, expected, root);
  const path = join(root, RECOVERY_MANIFEST_FILENAME);
  const manifest = existsSync(path)
    ? parseStandardRecoveryManifest(
        boundedRead(path, 16 * 1024 * 1024, 'Invalid recovery manifest').toString('utf8'),
      )
    : null;
  const publicIdentity = identity(root);
  const databases = databasePlacements(root, files, manifest);
  if (
    manifest &&
    (!isDeepStrictEqual(
      manifest.files,
      files.filter((f) => f.path !== RECOVERY_MANIFEST_FILENAME),
    ) ||
      !isDeepStrictEqual(publicIdentity, manifest.identity) ||
      manifest.archiveFile !== basename(archive).replace(/\.partial$/, ''))
  ) {
    throw new Error('Archive does not match recovery manifest');
  }
  const results = {
    ...checkChains(root, files),
    databasesChecked: 0,
    sqliteTablesChecked: 0,
    indexesChecked: 0,
    identityChecked: !!publicIdentity,
  };
  let toolPolicy = false;
  for (const file of files) {
    const placement = databases.find((row) => row.stagedPath === file.path);
    if (placement || /\.(db|sqlite|sqlite3)$/i.test(file.path)) {
      if (manifest && !placement) throw new Error('Unmanaged SQLite file in standard archive');
      const info = inspectDatabase(join(root, file.path));
      if (placement?.role === 'runtime') toolPolicy = info.policy;
      results.databasesChecked++;
      results.sqliteTablesChecked += info.count;
    }
    if (/(?:-wal|-shm|-journal)$/.test(file.path))
      throw new Error('Unexpected SQLite companion file');
  }
  const measured = captureRecoveryWatermark(root);
  for (const file of measured.projections.embeddings) {
    checkIndex(
      file.path,
      boundedRead(join(root, file.path), 512 * 1024 * 1024, 'Invalid index file').toString('utf8'),
    );
    results.indexesChecked++;
  }
  if (manifest) {
    const caseEntry = databases.find((row) => row.archivePath === 'case-index.sqlite');
    if (caseEntry)
      measured.projections.caseIndex = {
        ...files.find((f) => f.path === caseEntry.stagedPath),
        path: 'case-index.sqlite',
      };
    results.watermarkCoverage =
      manifest.watermark.version === 2 ? 'full-chain-digest' : 'legacy-head-only';
    let expectedMeasured = { ...measured, capturedAt: manifest.watermark.capturedAt };
    if (manifest.watermark.version !== 2) {
      // Historical read-only verification: compare the legacy head-only
      // fields and report the truthfully weaker coverage.
      delete expectedMeasured.version;
      expectedMeasured.chains = expectedMeasured.chains.map((chain) => {
        const legacy = { ...chain };
        delete legacy.blocksDigest;
        return legacy;
      });
    }
    if (
      !Number.isFinite(Date.parse(manifest.watermark.capturedAt)) ||
      !isDeepStrictEqual(expectedMeasured, manifest.watermark) ||
      toolPolicy !== manifest.capabilities.includes('restore-grants')
    ) {
      throw new Error('Recovery watermark or policy coverage mismatch');
    }
  } else {
    results.watermarkCoverage = 'none';
  }
  results.legacyTier2ReenrollmentRequired = materializeRecoverySoulPolicy(root, files);
  return { manifest, databases, results };
}
