/**
 * The scheduler's scheduled-backup job owns cron cadence. Legacy callers may
 * request an interval only while no backup cron is configured. Both use the same
 * per-root lock, durable evidence and retention policy.
 */
import { mkdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { z } from 'zod';

import { acquireProcessLock } from './process-lock.js';
import { LOG_LEVEL, NODE_ENV } from '../../config/env-registry.js';
import { getDataDir } from '../../config/paths.js';
import type { BackupDrillResult } from '../cli/commands/backup.js';
import { writePrivateAtomicFile } from '../config/private-atomic-file.js';
import { createPinoLogger } from '../logging/pino.js';
import { writeSecurityAudit } from '../logging/security-audit.js';

const log = createPinoLogger({ level: LOG_LEVEL.read(process.env) });

export const DEFAULT_BACKUP_INTERVAL_MS = 24 * 60 * 60 * 1000; // 24h
export const MIN_BACKUP_INTERVAL_MS = 5 * 60 * 1000; // 5 min
export const MAX_BACKUP_INTERVAL_MS = 7 * 24 * 60 * 60 * 1000; // 7 days
export const DEFAULT_DRILL_EVERY_N = 7;

const count = z.number().int().nonnegative();
const timestamp = z.string().datetime({ offset: true });
const coverage = z.object({
  manifestVerified: z.boolean(),
  chainsChecked: count,
  blocksChecked: count,
  databasesChecked: count,
  sqliteTablesChecked: count,
  indexesChecked: count,
  identityChecked: z.boolean(),
  credentialRecovery: z.enum(['not-included', 'not-verified', 'verified']),
});

// Do not persist configuration as evidence. Read cadence and nextRun from the
// authoritative task store even when a separate worker wrote the backup state.
const evidence = z
  .object({
    lastSuccessAt: timestamp.optional(),
    lastSuccessFile: z.string().optional(),
    lastSuccessSizeBytes: count.optional(),
    lastError: z.string().optional(),
    lastErrorAt: timestamp.optional(),
    lastDrillAt: timestamp.optional(),
    lastDrillFile: z.string().optional(),
    lastDrillOk: z.boolean().optional(),
    lastDrillError: z.string().optional(),
    lastCoverage: coverage.optional(),
    lastScheduledFor: timestamp.optional(),
    lastScheduledStatus: z.enum(['running', 'success', 'failed']).optional(),
    totalSuccess: count,
    totalFailures: count,
    totalDrills: count,
  })
  .refine((value) => !!value.lastScheduledFor === !!value.lastScheduledStatus);
const savedState = z.object({ schemaVersion: z.literal(1), state: evidence });

export type ScheduledBackupState = z.infer<typeof evidence> & {
  enabled: boolean;
  intervalMs?: number;
  nextRun?: string;
};

export interface ScheduledBackupOptions {
  rawEnv?: NodeJS.ProcessEnv;
  intervalMs?: number;
  schedule?: 'interval' | 'cron';
  /** Test seam — substitute the backup creator. */
  createBackupFn?: () => Promise<{
    backupPath: string;
    file: string;
    size: number;
  }>;
  /** Test seam — substitute the restore-drill. */
  drillFn?: (backupPath: string) => Promise<z.infer<typeof coverage> | void>;
  /** Test seam — substitute the cleaner. */
  cleanFn?: () => Promise<void>;
  /** Per-tick callback for tests. */
  onTick?: (state: ScheduledBackupState) => void;
}

export interface ScheduledBackupHandle {
  stop: () => void;
  /** Run a single tick now (test/manual). Pass `{ forceDrill: true }` to bypass every-N gating (cron task path). */
  tickNow: (opts?: {
    forceDrill?: boolean;
    scheduledFor?: string;
  }) => Promise<ScheduledBackupState>;
  state: () => ScheduledBackupState;
}

const states = new Map<string, ScheduledBackupState>();
const unreadable = 'Persisted backup status is unreadable';

function statePath(rawEnv: NodeJS.ProcessEnv): string {
  return join(getDataDir(rawEnv), 'state', 'scheduled-backup.json');
}

function useDisk(rawEnv: NodeJS.ProcessEnv): boolean {
  // Test callers must name the fixture root, including in child processes.
  return (
    !!rawEnv.MEMPHIS_DATA_DIR ||
    (!('VITEST' in process.env) && NODE_ENV.read(process.env) !== 'test')
  );
}

function stateFor(rawEnv: NodeJS.ProcessEnv): ScheduledBackupState {
  const path = statePath(rawEnv);
  const cached = states.get(path);
  if (!useDisk(rawEnv) && cached) return cached;
  const state: ScheduledBackupState = {
    enabled: false,
    totalSuccess: 0,
    totalFailures: 0,
    totalDrills: 0,
  };
  if (useDisk(rawEnv)) {
    try {
      Object.assign(state, savedState.parse(JSON.parse(readFileSync(path, 'utf8'))).state);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') state.lastError = unreadable;
    }
  }
  if (cached?.intervalMs) {
    state.intervalMs = cached.intervalMs;
    state.enabled = true;
  }
  states.set(path, state);
  return state;
}

function persist(rawEnv: NodeJS.ProcessEnv, state: ScheduledBackupState): void {
  if (!useDisk(rawEnv)) return;
  const path = statePath(rawEnv);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writePrivateAtomicFile(path, JSON.stringify({ schemaVersion: 1, state: evidence.parse(state) }));
}

// An unreadable task store (null) cannot authorize an interval fallback.
function backupCron(
  rawEnv: NodeJS.ProcessEnv,
): { enabled: boolean; nextRun?: string } | null | undefined {
  if (!useDisk(rawEnv)) return;
  const path = join(getDataDir(rawEnv), 'config', 'scheduler', 'tasks.json');
  try {
    const tasks: unknown = JSON.parse(readFileSync(path, 'utf8'));
    if (!Array.isArray(tasks)) return null;
    const jobs = tasks.filter(
      (task) => task?.command?.type === 'builtin' && task.command.job === 'scheduled-backup',
    );
    const job = jobs.find((task) => task.enabled === true);
    if (job) return { enabled: true, nextRun: timestamp.safeParse(job.nextRun).data };
    if (jobs.length > 0) return { enabled: false };
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? undefined : null;
  }
}

function readIntervalFromEnv(rawEnv: NodeJS.ProcessEnv): number | null {
  const raw = rawEnv.MEMPHIS_BACKUP_INTERVAL_MS?.trim();
  if (!raw) return null;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) return null;
  if (parsed < MIN_BACKUP_INTERVAL_MS || parsed > MAX_BACKUP_INTERVAL_MS) return null;
  return Math.floor(parsed);
}

function readDrillEveryN(rawEnv: NodeJS.ProcessEnv): number {
  const raw = rawEnv.MEMPHIS_BACKUP_DRILL_EVERY_N?.trim();
  if (!raw) return DEFAULT_DRILL_EVERY_N;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < 1) return DEFAULT_DRILL_EVERY_N;
  return Math.floor(parsed);
}

function readKeep(rawEnv: NodeJS.ProcessEnv): number {
  const raw = rawEnv.MEMPHIS_BACKUP_KEEP?.trim();
  if (!raw) return 7;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < 1) return 7;
  return Math.floor(parsed);
}

/** Extract and validate archived chains and SQLite, without touching live state. */
async function defaultDrill(backupPath: string): Promise<BackupDrillResult> {
  const { drillBackup } = await import('../cli/commands/backup.js');
  const result = await drillBackup(backupPath, { recordVerification: true });
  if (!result.manifestVerified || !result.chainsChecked || !result.blocksChecked) {
    throw new Error('Insufficient scheduled backup coverage');
  }
  return result;
}

/**
 * Start the scheduled backup loop. Returns a handle so shutdown can stop it.
 *
 * Returns a no-op handle when MEMPHIS_BACKUP_INTERVAL_MS is unset and
 * no explicit intervalMs override is passed — operators must opt in.
 * Default behaviour is silent no-op.
 */
export function startScheduledBackupLoop(
  options: ScheduledBackupOptions = {},
): ScheduledBackupHandle {
  const rawEnv = options.rawEnv ?? process.env;
  let state = stateFor(rawEnv);
  // Interval is bound at setInterval and can't change post-start.
  // drillEveryN + keep ARE classified hot in mutability.ts, so we
  // re-read them on every tick (Codex Round 6 P2 fix on PR #120).
  const task = backupCron(rawEnv);
  const cron = task?.enabled ?? options.schedule === 'cron';
  const root = getDataDir(rawEnv);
  // A custom root must never fall back to the process's operational database.
  const source = rawEnv === process.env ? {} : { memphisRoot: root };
  const interval =
    cron || task !== undefined ? null : (options.intervalMs ?? readIntervalFromEnv(rawEnv));
  const drillFn = options.drillFn ?? defaultDrill;

  const createBackupFn =
    options.createBackupFn ??
    (async () => {
      // Dynamic import to avoid pulling backup module into tests
      // that just want to stub createBackupFn.
      const { createBackup } = await import('../cli/commands/backup.js');
      const result = await createBackup({ ...source, tag: 'scheduled', showProgress: false });
      return { backupPath: result.backupPath, file: result.file, size: result.size };
    });
  const cleanFn =
    options.cleanFn ??
    (async () => {
      // Re-read keep on each clean so /config set MEMPHIS_BACKUP_KEEP
      // actually takes effect immediately.
      const { cleanBackups } = await import('../cli/commands/backup.js');
      await cleanBackups({ memphisRoot: root, keep: readKeep(rawEnv), tag: 'scheduled' });
    });

  let inFlight = false;

  const run = async (forceDrill: boolean): Promise<void> => {
    try {
      // Re-read on each tick so hot-reload via /config set picks up.
      const drillEveryN = readDrillEveryN(rawEnv);
      log.info({ event: 'backup.scheduled.start' }, 'scheduled backup starting');
      const result = await createBackupFn();
      // Restore-drill every Nth success, or forced (cron path: force=true)
      if (
        forceDrill ||
        state.lastDrillOk === false ||
        (state.totalSuccess + 1) % drillEveryN === 0
      ) {
        state.lastDrillFile = result.file;
        try {
          const checked = await drillFn(result.backupPath);
          state.lastCoverage = checked ? coverage.parse(checked) : undefined;
          state.lastDrillAt = new Date().toISOString();
          state.lastDrillOk = true;
          state.lastDrillError = undefined;
          state.totalDrills += 1;
          log.info(
            { event: 'backup.scheduled.drill.success', file: result.file },
            'restore-drill verified archived chains and SQLite; credentials not verified',
          );
        } catch {
          state.lastDrillAt = new Date().toISOString();
          state.lastDrillOk = false;
          state.lastDrillError = 'Scheduled backup drill failed';
          state.lastError = state.lastDrillError;
          state.lastErrorAt = state.lastDrillAt;
          state.totalFailures += 1;
          state.totalDrills += 1;
          log.error(
            {
              event: 'backup.scheduled.drill.failed',
              file: result.file,
              error: state.lastDrillError,
            },
            'restore-drill FAILED — backup may not be restorable',
          );
          writeSecurityAudit({
            action: 'system.backup.drill_failed',
            status: 'blocked',
            details: { file: result.file, error: state.lastDrillError },
          });
          return;
        }
      }

      // A failed required drill cannot refresh the last successful archive.
      state.lastSuccessAt = new Date().toISOString();
      state.lastSuccessFile = result.file;
      state.lastSuccessSizeBytes = result.size;
      state.lastError = undefined;
      state.lastErrorAt = undefined;
      state.totalSuccess += 1;
      log.info(
        {
          event: 'backup.scheduled.success',
          file: result.file,
          sizeBytes: result.size,
        },
        'scheduled backup succeeded',
      );
      writeSecurityAudit({
        action: 'system.backup.scheduled',
        status: 'allowed',
        details: { file: result.file, sizeBytes: result.size },
      });

      try {
        await cleanFn();
      } catch {
        log.warn({ event: 'backup.scheduled.clean.failed' }, 'backup cleanup failed (non-fatal)');
      }
    } catch {
      const message = 'Scheduled backup creation failed';
      state.lastError = message;
      state.lastErrorAt = new Date().toISOString();
      state.totalFailures += 1;
      log.error({ event: 'backup.scheduled.failed', error: message }, 'scheduled backup FAILED');
      writeSecurityAudit({
        action: 'system.backup.scheduled_failed',
        status: 'blocked',
        details: { error: message },
      });
    }
  };

  const tickNow: ScheduledBackupHandle['tickNow'] = async (opts = {}) => {
    const failed = (message: string): ScheduledBackupState => ({
      ...state,
      lastError: message,
      lastErrorAt: new Date().toISOString(),
    });
    if (inFlight) return failed('Scheduled backup already running');
    inFlight = true;
    let lock: ReturnType<typeof acquireProcessLock> | undefined;
    try {
      if (useDisk(rawEnv)) {
        lock = acquireProcessLock({ dataDir: join(root, 'state', 'scheduled-backup') });
        if (!lock.acquired) return failed('Scheduled backup already running');
        state = stateFor(rawEnv);
        state.enabled = cron || interval !== null;
        if (state.lastError === unreadable) return state;
      }
      const occurrence = opts.scheduledFor;
      if (occurrence) {
        if (!timestamp.safeParse(occurrence).success) return failed('Invalid backup occurrence');
        if (
          state.lastScheduledFor &&
          Date.parse(occurrence) <= Date.parse(state.lastScheduledFor)
        ) {
          if (Date.parse(occurrence) < Date.parse(state.lastScheduledFor)) {
            return failed('Superseded backup occurrence');
          }
          if (state.lastScheduledStatus === 'running') {
            // The previous owner died after claiming this occurrence. Its archive
            // may already have been published. Never repeat uncertain side effects.
            state.lastScheduledStatus = 'failed';
            state.lastError = 'Interrupted backup, outcome unknown';
            state.lastErrorAt = new Date().toISOString();
            state.totalFailures += 1;
            persist(rawEnv, state);
          }
          return state;
        }
        // Persist the claim before any archive, drill or retention side effect.
        state.lastScheduledFor = occurrence;
        state.lastScheduledStatus = 'running';
        persist(rawEnv, state);
      }
      await run(opts.forceDrill === true);
      if (occurrence) {
        state.lastScheduledStatus =
          state.lastError || state.lastDrillOk === false ? 'failed' : 'success';
      }
      persist(rawEnv, state);
      return state;
    } catch {
      return failed('Backup status could not be persisted');
    } finally {
      lock?.release();
      inFlight = false;
      options.onTick?.(state);
    }
  };

  if (interval === null) {
    state.enabled = cron;
    state.intervalMs = undefined;
    return {
      stop: () => {},
      tickNow,
      state: () => state,
    };
  }

  state.enabled = true;
  state.intervalMs = interval;
  const timer = setInterval(() => {
    if (backupCron(rawEnv) === undefined) void tickNow();
  }, interval);
  if (typeof timer === 'object' && 'unref' in timer) {
    timer.unref();
  }

  log.info(
    {
      event: 'backup.scheduled.loop.started',
      intervalMs: interval,
      drillEveryN: readDrillEveryN(rawEnv),
      keep: readKeep(rawEnv),
    },
    'scheduled backup loop started',
  );

  return {
    stop: () => {
      clearInterval(timer);
      states.delete(statePath(rawEnv));
    },
    tickNow,
    state: () => state,
  };
}

/** Snapshot for /status payloads. */
export function getScheduledBackupState(rawEnv: NodeJS.ProcessEnv = process.env): {
  state: ScheduledBackupState;
  ageMs: number | null;
  isStale: boolean;
} {
  const state = stateFor(rawEnv);
  const cron = backupCron(rawEnv);
  if (cron) {
    state.enabled = cron.enabled;
    state.nextRun = cron.nextRun;
    state.intervalMs = undefined;
  } else if (cron === null) {
    state.enabled = false;
    state.lastError = 'Backup schedule is unreadable';
  }
  const ageMs = state.lastSuccessAt ? Date.now() - new Date(state.lastSuccessAt).getTime() : null;
  const intervalMs = cron
    ? DEFAULT_BACKUP_INTERVAL_MS
    : (state.intervalMs ?? readIntervalFromEnv(rawEnv));
  const staleThreshold = readStaleThresholdMs(rawEnv, intervalMs);
  const isStale =
    state.enabled &&
    (ageMs === null ? !!state.lastError : staleThreshold !== null && ageMs > staleThreshold);
  return { state: { ...state }, ageMs, isStale };
}

function readStaleThresholdMs(rawEnv: NodeJS.ProcessEnv, intervalMs: number | null): number | null {
  const raw = rawEnv.MEMPHIS_BACKUP_STALE_ALERT_MS?.trim();
  if (raw) {
    const parsed = Number(raw);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  // Default: 2x the interval. If interval is unset, no staleness check.
  return intervalMs !== null ? intervalMs * 2 : null;
}

/** Test-only: clear state so a fresh loop can be started. */
export function __resetScheduledBackupForTests(): void {
  states.clear();
}
