/**
 * Tier-3 session persistence — survives daemon restart.
 *
 * Before this module: tier-3 sessions lived only in the in-memory Map
 * `const sessions = new Map<string, Tier3Session>()` inside
 * `tier3-session.ts`. Every daemon restart (graceful, crash, or
 * upgrade) wiped every active elevation, forcing the operator to
 * re-elevate after a `systemctl restart memphis` or
 * `memphis service restart`.
 *
 * After this module: grants are mirrored to disk at
 * `~/.memphis/state/tier3-sessions.json` (chmod 0600) as a schema-2
 * envelope:
 *
 *   { schemaVersion: 2, revocationVersion: N, sessions: [grant, ...] }
 *
 * Each grant is bound to an opaque `grantId`, `principal` (equal to the
 * actor in the current model), `surface`, `actorId`, `scope`, issue time
 * (`grantedAt`), expiry (`expiresAt`) and the `revocationVersion` it was
 * issued under. Unknown schema versions, unknown scopes and unbound v2
 * entries are rejected explicitly; a legacy schema-1 array is migrated
 * preserving its original time bounds and issued with
 * `revocationVersion: 0` (so upgrading does not extend a grant).
 *
 * Persistence format: JSON envelope. No passphrase, no hash, no recovery
 * secret — just the elevation metadata. The grant was already authorized
 * when it was first written.
 *
 * Atomic writes via tmp + rename pattern.
 *
 * Feature gate: `MEMPHIS_TIER3_PERSIST=0` disables persistence
 * (sessions back to in-memory only). Default: enabled.
 */
import fs from 'node:fs';
import path from 'node:path';

import type { Tier3Session } from './tier3-session.js';

export const TIER3_GRANT_SCOPE = 'tier3:session' as const;
export const TIER3_PERSIST_SCHEMA_VERSION = 2 as const;

// Mirror of `TIER_3_TTL_MS` from tier3-session.ts. Inlined here to
// break the import cycle (tier3-session.ts imports this module's
// functions at top level + calls hydrateFromDisk() at module load,
// which races a `const TIER_3_TTL_MS` import from the same module
// and triggers a TDZ ReferenceError on STATE_DIR_NAME). Keep in sync
// with tier3-session.ts if the TTL ever changes — both files are
// part of the same logical change unit.
const TIER_3_TTL_MS_FOR_VALIDATION = 3 * 60 * 60 * 1000;

const FILE_NAME = 'tier3-sessions.json';
const STATE_DIR_NAME = 'state';

export interface Tier3PersistenceState {
  schemaVersion: typeof TIER3_PERSIST_SCHEMA_VERSION;
  revocationVersion: number;
  sessions: Tier3Session[];
  migratedFromLegacy: boolean;
}

/**
 * Resolve the persistence file path. Uses `MEMPHIS_HOME` env if set,
 * else `~/.memphis/`. The `state/` subdirectory is shared with
 * `self-modify-revert.ts` (per `src/config/paths.ts:111` allow-list).
 */
export function getPersistencePath(rawEnv: NodeJS.ProcessEnv = process.env): string {
  const home = rawEnv.MEMPHIS_HOME ?? path.join(rawEnv.HOME ?? '/tmp', '.memphis');
  return path.join(home, STATE_DIR_NAME, FILE_NAME);
}

function isFeatureEnabled(rawEnv: NodeJS.ProcessEnv = process.env): boolean {
  const flag = (rawEnv.MEMPHIS_TIER3_PERSIST ?? '1').trim();
  return flag !== '0' && flag.toLowerCase() !== 'false';
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function normalizedScope(raw: unknown): string[] | null {
  if (!Array.isArray(raw) || raw.length === 0) return null;
  const scopes: string[] = [];
  for (const entry of raw) {
    // Unknown capabilities/scopes are denied explicitly, never mapped to a
    // permissive default.
    if (typeof entry !== 'string' || entry !== TIER3_GRANT_SCOPE) return null;
    scopes.push(entry);
  }
  return [...new Set(scopes)];
}

function validateSession(
  raw: unknown,
  now: number,
  mode: 'v2' | 'legacy',
): Tier3Session | null {
  if (!isRecord(raw)) return null;
  const obj = raw;
  if (obj.tier !== 3) return null;
  if (typeof obj.grantedAt !== 'number' || !Number.isFinite(obj.grantedAt)) return null;
  if (typeof obj.expiresAt !== 'number' || !Number.isFinite(obj.expiresAt)) return null;
  const actorId = obj.actorId;
  if (typeof actorId !== 'string' || actorId.length === 0) return null;
  const surface = obj.surface;
  if (surface !== 'tui' && surface !== 'telegram' && surface !== 'http' && surface !== 'cli') {
    return null;
  }
  // Replay-attack defense — a tampered state file can claim arbitrary
  // grantedAt/expiresAt values. Without these bounds an attacker who
  // writes the file (same-uid local process, restored backup from
  // another host) could plant `expiresAt: 9999999999999` for permanent
  // elevation, or `grantedAt: future` so the TTL clamp itself stretches
  // indefinitely. Both bounds are required: clamp expiresAt to
  // grantedAt+TTL AND clamp grantedAt to "not in the future".
  // Small grace (60s) on grantedAt handles minor clock skew across
  // suspend/resume; anything bigger looks like tampering.
  const GRANT_CLOCK_SKEW_MS = 60_000;
  if (obj.grantedAt > now + GRANT_CLOCK_SKEW_MS) return null;
  if (obj.expiresAt > obj.grantedAt + TIER_3_TTL_MS_FOR_VALIDATION) return null;

  const scope = normalizedScope(obj.scope);
  const grantId = obj.grantId;
  const principal = obj.principal;
  const revocationVersion = obj.revocationVersion;
  const hasBinding =
    typeof grantId === 'string' &&
    grantId.length > 0 &&
    typeof principal === 'string' &&
    principal.length > 0 &&
    scope !== null &&
    typeof revocationVersion === 'number' &&
    Number.isSafeInteger(revocationVersion) &&
    revocationVersion >= 0;

  if (!hasBinding) {
    if (mode !== 'legacy') return null;
    // Schema-1 JSON arrays carried only the time bounds and actor identity.
    // Migrate without extending the original grant: same grantedAt/expiresAt,
    // issued under revocationVersion 0.
    return {
      grantId: `legacy:${surface}:${actorId}:${Math.trunc(obj.grantedAt)}`,
      principal: actorId,
      surface,
      actorId,
      scope: [TIER3_GRANT_SCOPE],
      tier: 3,
      grantedAt: obj.grantedAt,
      expiresAt: obj.expiresAt,
      revocationVersion: 0,
    };
  }
  if (principal !== actorId) return null;
  return {
    grantId,
    principal,
    surface,
    actorId,
    scope,
    tier: 3,
    grantedAt: obj.grantedAt,
    expiresAt: obj.expiresAt,
    revocationVersion,
  };
}

function emptyState(): Tier3PersistenceState {
  return {
    schemaVersion: TIER3_PERSIST_SCHEMA_VERSION,
    revocationVersion: 0,
    sessions: [],
    migratedFromLegacy: false,
  };
}

/**
 * Read the persisted tier-3 state. Expired entries are dropped; sessions
 * issued under an older revocation version are dropped. Returns an empty
 * state on I/O failure, corrupt JSON or an unsupported schema version —
 * fail closed, never invent a grant.
 */
export function loadTier3PersistenceState(
  rawEnv: NodeJS.ProcessEnv = process.env,
): Tier3PersistenceState {
  if (!isFeatureEnabled(rawEnv)) return emptyState();
  const filePath = getPersistencePath(rawEnv);
  try {
    if (!fs.existsSync(filePath)) return emptyState();
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf-8')) as unknown;
    const now = Date.now();
    let entries: unknown[];
    let revocationVersion = 0;
    let migratedFromLegacy = false;
    let mode: 'v2' | 'legacy' = 'v2';

    if (Array.isArray(parsed)) {
      entries = parsed;
      migratedFromLegacy = true;
      mode = 'legacy';
    } else if (isRecord(parsed)) {
      if (parsed.schemaVersion !== TIER3_PERSIST_SCHEMA_VERSION) {
        console.warn('[tier3-persistence] unsupported state schema version — ignoring');
        return emptyState();
      }
      if (
        typeof parsed.revocationVersion !== 'number' ||
        !Number.isSafeInteger(parsed.revocationVersion) ||
        parsed.revocationVersion < 0 ||
        !Array.isArray(parsed.sessions)
      ) {
        console.warn('[tier3-persistence] state envelope malformed — ignoring');
        return emptyState();
      }
      revocationVersion = parsed.revocationVersion;
      entries = parsed.sessions;
    } else {
      console.warn('[tier3-persistence] state file has unexpected shape — ignoring');
      return emptyState();
    }

    const out: Tier3Session[] = [];
    for (const entry of entries) {
      const validated = validateSession(entry, now, mode);
      if (!validated) continue;
      if (validated.revocationVersion !== revocationVersion) continue;
      if (validated.expiresAt <= now) continue;
      out.push(validated);
    }
    return {
      schemaVersion: TIER3_PERSIST_SCHEMA_VERSION,
      revocationVersion,
      sessions: out,
      migratedFromLegacy,
    };
  } catch {
    console.warn('[tier3-persistence] state unreadable — starting with empty Map');
    return emptyState();
  }
}

/**
 * Compatibility wrapper returning only the live sessions.
 */
export function loadPersistedSessions(
  rawEnv: NodeJS.ProcessEnv = process.env,
): Tier3Session[] {
  return loadTier3PersistenceState(rawEnv).sessions;
}

/**
 * Atomically persist the in-memory session map and revocation version to disk.
 *
 * Errors are logged but not thrown. A failed persist means the next
 * daemon restart won't see the grant, which degrades gracefully to
 * "operator must re-elevate".
 */
export function persistTier3PersistenceState(
  sessions: Iterable<[string, Tier3Session]>,
  revocationVersion: number,
  rawEnv: NodeJS.ProcessEnv = process.env,
): void {
  if (!isFeatureEnabled(rawEnv)) return;
  const filePath = getPersistencePath(rawEnv);
  try {
    const dir = path.dirname(filePath);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    }
    const arr: Tier3Session[] = [];
    for (const [, session] of sessions) {
      arr.push({
        ...session,
        scope: [...session.scope],
      });
    }
    const payload = {
      schemaVersion: TIER3_PERSIST_SCHEMA_VERSION,
      revocationVersion,
      sessions: arr,
    };
    const tmpPath = filePath + '.tmp';
    // Symlink defense — an attacker (same-uid local process) could
    // pre-create $tmpPath as a symlink targeting an arbitrary writable
    // path (e.g. ~/.config/systemd/user/), and our writeFileSync would
    // follow it and clobber the target. unlinkSync the tmp first to
    // remove any pre-planted symlink. ENOENT (no file) is the happy
    // path so swallow it; other errors propagate to the outer catch.
    try {
      fs.unlinkSync(tmpPath);
    } catch (e) {
      const errno = (e as NodeJS.ErrnoException).code;
      if (errno !== 'ENOENT') throw e;
    }
    // Atomic write — openSync with O_CREAT|O_WRONLY|O_EXCL prevents
    // TOCTOU between the unlink above and the open; fsync before
    // rename guarantees the data blocks reach disk before the rename
    // makes them visible as the canonical state file.
    const fd = fs.openSync(
      tmpPath,
      fs.constants.O_CREAT | fs.constants.O_WRONLY | fs.constants.O_EXCL,
      0o600,
    );
    try {
      fs.writeSync(fd, JSON.stringify(payload, null, 2));
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmpPath, filePath);
  } catch {
    console.warn('[tier3-persistence] save failed — in-memory state intact');
  }
}

/**
 * Compatibility wrapper for callers/tests that only pass sessions; the
 * envelope revocation version is derived from the highest session version.
 */
export function persistSessions(
  sessions: Iterable<[string, Tier3Session]>,
  rawEnv: NodeJS.ProcessEnv = process.env,
): void {
  const entries = [...sessions];
  let revocationVersion = 0;
  for (const [, session] of entries) {
    if (
      typeof session.revocationVersion === 'number' &&
      Number.isSafeInteger(session.revocationVersion) &&
      session.revocationVersion > revocationVersion
    ) {
      revocationVersion = session.revocationVersion;
    }
  }
  persistTier3PersistenceState(entries, revocationVersion, rawEnv);
}

/**
 * Wipe the persistence file. Used by tests + by `vault reset` flow
 * (operator passphrase rotation invalidates all prior elevations
 * implicitly, but we also want the persisted state cleared so a
 * subsequent daemon restart doesn't try to load stale grants).
 */
export function clearPersistedSessions(rawEnv: NodeJS.ProcessEnv = process.env): void {
  const filePath = getPersistencePath(rawEnv);
  try {
    if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
  } catch {
    console.warn('[tier3-persistence] clear failed');
  }
}
