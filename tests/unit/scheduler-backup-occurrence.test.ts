import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  __resetScheduledBackupForTests,
  getScheduledBackupState,
  MIN_BACKUP_INTERVAL_MS,
  startScheduledBackupLoop,
} from '../../src/infra/runtime/scheduled-backup.js';
import { executeBuiltinSchedulerJob } from '../../src/infra/runtime/scheduler-builtins.js';
import { isValidSchedulerTaskTransition } from '../../src/infra/runtime/scheduler-status.js';
import {
  beginScheduledTaskRun,
  completeScheduledTaskRun,
  getSchedulerTasksPath,
  loadTasks,
  MemphisScheduler,
  reconcileScheduledTasks,
  recoverInterruptedScheduledTaskRuns,
  saveTasks,
} from '../../src/infra/runtime/scheduler.js';
import type { WorkItemRecord } from '../../src/infra/storage/sqlite/repositories/work-item-repository.js';
import {
  executeScheduledTaskWorkPayload,
  finalizeCompletedScheduledTaskWork,
  parseScheduledTaskWorkPayload,
} from '../../src/infra/work/scheduler-work.js';
import type { WorkPollingService } from '../../src/infra/work/work-polling-service.js';

const archive = vi.hoisted(() => ({
  createBackup: vi.fn(),
  drillBackup: vi.fn(),
  cleanBackups: vi.fn(),
}));
vi.mock('../../src/infra/cli/commands/backup.js', () => archive);
vi.mock('../../src/infra/storage/chain-adapter.js', () => ({ appendBlock: vi.fn() }));
vi.mock('../../src/infra/runtime/reflection-loop.js', () => ({}));
vi.mock('../../src/infra/cli/utils/doctor-v2.js', () => ({}));
vi.mock('../../src/infra/http/health.js', () => ({}));
vi.mock('../../src/mcp/tools/slo-status.js', () => ({}));
vi.mock('../../src/gateway/channels/telegram-send.js', () => ({}));

const id = 'builtin-scheduled-backup';
const due = '2026-12-22T01:00:00.000Z';
const next = '2026-12-23T01:00:00.000Z';
const now = '2026-12-22T01:02:00.000Z';
const coverage = {
  manifestVerified: true,
  chainsChecked: 2,
  blocksChecked: 5,
  databasesChecked: 1,
  sqliteTablesChecked: 3,
  indexesChecked: 1,
  identityChecked: true,
  credentialRecovery: 'not-included',
};
const success = { taskId: id, output: 'complete', success: true, durationMs: 1 };

function schedule(): void {
  new MemphisScheduler().addTask({
    id,
    name: 'Memphis scheduled backup',
    cron: '0 2 * * *',
    timezone: 'Europe/Warsaw',
    enabled: true,
    command: { type: 'builtin', job: 'scheduled-backup' },
  });
  const [task] = loadTasks();
  saveTasks([{ ...task, nextRun: due }]);
}

describe('V09 scheduled backup occurrences', () => {
  let root: string;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'memphis-backup-occurrence-'));
    vi.stubEnv('MEMPHIS_DATA_DIR', root);
    vi.stubEnv('MEMPHIS_BACKUP_INTERVAL_MS', String(MIN_BACKUP_INTERVAL_MS));
    vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] });
    vi.setSystemTime(new Date(now));
    archive.createBackup.mockResolvedValue({
      file: 'scheduled.tar.gz',
      backupPath: join(root, 'scheduled.tar.gz'),
      size: 33,
    });
    archive.drillBackup.mockResolvedValue({ ...coverage, privateField: 'do-not-persist' });
    archive.cleanBackups.mockResolvedValue({});
    schedule();
  });

  afterEach(() => {
    __resetScheduledBackupForTests();
    vi.useRealTimers();
    vi.unstubAllEnvs();
    vi.resetAllMocks();
  });

  it('runs one due cron after restart, persists nextRun and ages only the cron evidence', async () => {
    const fallback = startScheduledBackupLoop();
    expect(vi.getTimerCount()).toBe(0);
    await Promise.all([new MemphisScheduler().tick(), new MemphisScheduler().tick()]);
    __resetScheduledBackupForTests();
    await new MemphisScheduler().tick();
    expect(beginScheduledTaskRun(id)).toBeNull();
    expect(archive.createBackup).toHaveBeenCalledOnce();
    expect(archive.drillBackup).toHaveBeenCalledWith(join(root, 'scheduled.tar.gz'), {
      recordVerification: true,
    });
    expect(archive.cleanBackups).toHaveBeenCalledWith(
      expect.objectContaining({ tag: 'scheduled' }),
    );
    expect(loadTasks()[0]).toMatchObject({ nextRun: next, lastStatus: 'success', runCount: 1 });
    vi.advanceTimersByTime(60 * 60 * 1000);
    const snapshot = getScheduledBackupState();
    expect(snapshot).toMatchObject({
      ageMs: 3_600_000,
      isStale: false,
      state: {
        enabled: true,
        nextRun: next,
        lastScheduledFor: due,
        lastScheduledStatus: 'success',
        lastSuccessSizeBytes: 33,
        lastDrillOk: true,
        totalSuccess: 1,
        totalDrills: 1,
      },
    });
    expect(snapshot.state.lastCoverage).toEqual(coverage);
    vi.advanceTimersByTime(48 * 60 * 60 * 1000);
    expect(getScheduledBackupState().isStale).toBe(true);
    expect(archive.createBackup).toHaveBeenCalledOnce();
    fallback.stop();
  });

  it('retains a due occurrence while reconciling unrelated missing defaults', () => {
    reconcileScheduledTasks({ apply: true });
    expect(loadTasks().find((task) => task.id === id)?.nextRun).toBe(due);
  });

  it('pauses a legacy interval as soon as the cron becomes authoritative', async () => {
    const [task] = loadTasks();
    saveTasks([]);
    const fallback = startScheduledBackupLoop();
    expect(vi.getTimerCount()).toBe(1);
    saveTasks([task]);
    await vi.advanceTimersByTimeAsync(MIN_BACKUP_INTERVAL_MS);
    expect(archive.createBackup).not.toHaveBeenCalled();
    expect(getScheduledBackupState().state).toMatchObject({ enabled: true, nextRun: due });
    fallback.stop();
  });

  it('respects a disabled cron even with an explicit interval', async () => {
    saveTasks([{ ...loadTasks()[0], enabled: false }]);
    const handle = startScheduledBackupLoop({ intervalMs: MIN_BACKUP_INTERVAL_MS });
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(MIN_BACKUP_INTERVAL_MS);
    expect(archive.createBackup).not.toHaveBeenCalled();
    expect(getScheduledBackupState().state.enabled).toBe(false);
    handle.stop();
  });

  it('refuses interval fallback when the scheduler store is inaccessible', () => {
    const data = mkdtempSync(join(tmpdir(), 'memphis-backup-no-store-'));
    writeFileSync(join(data, 'config'), 'blocked by fixture file');
    const rawEnv = { MEMPHIS_DATA_DIR: data };
    const fallback = startScheduledBackupLoop({ rawEnv, intervalMs: MIN_BACKUP_INTERVAL_MS });
    expect(vi.getTimerCount()).toBe(0);
    expect(getScheduledBackupState(rawEnv).state.lastError).toBe('Backup schedule is unreadable');
    fallback.stop();
  });

  it('persists an initial nextRun so a legacy unscheduled task can become due', async () => {
    saveTasks([{ ...loadTasks()[0], nextRun: null }]);
    await new MemphisScheduler().tick();
    expect(loadTasks()[0].nextRun).toBe(next);
    expect(archive.createBackup).not.toHaveBeenCalled();
    vi.setSystemTime(new Date(next));
    await new MemphisScheduler().tick();
    expect(archive.createBackup).toHaveBeenCalledOnce();
  });

  it('resumes an unclaimed occurrence and rejects a late result while its retry is running', async () => {
    const old = beginScheduledTaskRun(id)!;
    const [task] = loadTasks();
    saveTasks([{ ...task, leaseExpiresAt: now }]);
    expect(recoverInterruptedScheduledTaskRuns()).toEqual([id]);
    expect(loadTasks()[0]).toMatchObject({ lastStatus: 'failed', nextRun: due, leaseOwner: null });
    const retry = beginScheduledTaskRun(id)!;
    expect(retry.task.leaseOwner).not.toBe(old.task.leaseOwner);
    expect(retry.task.lastScheduledFor).toBe(due);
    await completeScheduledTaskRun(id, task.name, next, success, old.task.leaseOwner);
    expect(loadTasks()[0]).toMatchObject({ lastStatus: 'running', runCount: 0 });
    await completeScheduledTaskRun(id, task.name, next, success, retry.task.leaseOwner);
    expect(loadTasks()[0]).toMatchObject({ lastStatus: 'success', runCount: 1 });
  });

  it('replays the persisted result after the archive was verified but before task completion', async () => {
    const { task } = beginScheduledTaskRun(id)!;
    await executeBuiltinSchedulerJob('scheduled-backup', process.env, { scheduledFor: due });
    saveTasks([{ ...task, leaseOwner: '0' }]);
    __resetScheduledBackupForTests();
    await new MemphisScheduler().tick();
    expect(archive.createBackup).toHaveBeenCalledOnce();
    expect(archive.drillBackup).toHaveBeenCalledOnce();
    expect(archive.cleanBackups).toHaveBeenCalledOnce();
    expect(loadTasks()[0]).toMatchObject({ lastStatus: 'success', nextRun: next, runCount: 1 });
  });

  it('does not repeat an ambiguous occurrence after a process died in the creator', async () => {
    const entry = new URL('../../src/infra/runtime/scheduled-backup.ts', import.meta.url).href;
    const child = spawnSync(
      process.execPath,
      [
        '--import',
        import.meta.resolve('tsx'),
        '--input-type=module',
        '-e',
        `import { startScheduledBackupLoop } from ${JSON.stringify(entry)};
      await startScheduledBackupLoop({
        schedule: 'cron',
        createBackupFn: async () => process.exit(19),
      }).tickNow({ scheduledFor: '${due}' });`,
      ],
      {
        cwd: root,
        timeout: 15_000,
        env: {
          HOME: root,
          NODE_ENV: 'test',
          MEMPHIS_DATA_DIR: root,
          MEMPHIS_RUNTIME_ROOT: root,
          MEMPHIS_ENV_FILE: join(root, '.fixture-env'),
          RUST_CHAIN_BRIDGE_PATH: process.env.RUST_CHAIN_BRIDGE_PATH,
        },
      },
    );
    expect(child.status, child.stderr.toString()).toBe(19);
    await new MemphisScheduler().tick();
    expect(archive.createBackup).not.toHaveBeenCalled();
    expect(loadTasks()[0]).toMatchObject({ lastStatus: 'failed', nextRun: next });
    expect(getScheduledBackupState().isStale).toBe(true);
    expect(getScheduledBackupState().state).toMatchObject({
      lastScheduledStatus: 'failed',
      lastError: 'Interrupted backup, outcome unknown',
      totalFailures: 1,
    });
  });

  it('records a failed creation once and preserves earlier successful coverage across restart', async () => {
    await new MemphisScheduler().tick();
    vi.setSystemTime(new Date(next));
    archive.createBackup.mockRejectedValueOnce(new Error('private-failure-detail'));
    await new MemphisScheduler().tick();
    __resetScheduledBackupForTests();
    const replay = await executeBuiltinSchedulerJob('scheduled-backup', process.env, {
      scheduledFor: next,
    });
    expect(replay.success).toBe(false);
    expect(archive.createBackup).toHaveBeenCalledTimes(2);
    expect(getScheduledBackupState().state).toMatchObject({
      totalSuccess: 1,
      totalFailures: 1,
      lastCoverage: coverage,
      lastSuccessAt: now,
      lastSuccessFile: 'scheduled.tar.gz',
      lastSuccessSizeBytes: 33,
      lastErrorAt: next,
      lastScheduledStatus: 'failed',
    });
    const path = join(root, 'state', 'scheduled-backup.json');
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(readFileSync(path, 'utf8')).not.toContain('private-failure-detail');
    expect(readFileSync(getSchedulerTasksPath(), 'utf8')).not.toContain('private-failure-detail');
  });

  it('ages the last verified file across a failed drill and a fresh reader', async () => {
    await new MemphisScheduler().tick();
    vi.setSystemTime(new Date(next));
    archive.createBackup.mockResolvedValueOnce({
      file: 'failed.tar.gz',
      backupPath: join(root, 'failed.tar.gz'),
      size: 77,
    });
    archive.drillBackup.mockRejectedValueOnce(new Error('private drill failure'));
    await new MemphisScheduler().tick();
    __resetScheduledBackupForTests();
    expect(getScheduledBackupState()).toMatchObject({
      ageMs: Date.parse(next) - Date.parse(now),
      state: {
        totalSuccess: 1,
        totalFailures: 1,
        totalDrills: 2,
        lastSuccessAt: now,
        lastSuccessFile: 'scheduled.tar.gz',
        lastSuccessSizeBytes: 33,
        lastCoverage: coverage,
        lastDrillAt: next,
        lastDrillFile: 'failed.tar.gz',
        lastDrillOk: false,
        lastScheduledStatus: 'failed',
      },
    });
    expect(archive.cleanBackups).toHaveBeenCalledOnce();
  });

  it('rejects an empty chain drill and never cleans up after failed verification', async () => {
    archive.drillBackup.mockResolvedValueOnce({ ...coverage, chainsChecked: 0, blocksChecked: 0 });
    await new MemphisScheduler().tick();
    __resetScheduledBackupForTests();
    expect(loadTasks()[0].lastStatus).toBe('failed');
    expect(getScheduledBackupState().state).toMatchObject({
      totalDrills: 1,
      lastDrillOk: false,
      lastScheduledStatus: 'failed',
    });
    expect(archive.cleanBackups).not.toHaveBeenCalled();
  });

  it('leaves unreadable occurrence evidence intact and refuses a blind rerun', async () => {
    mkdirSync(join(root, 'state'));
    const path = join(root, 'state', 'scheduled-backup.json');
    writeFileSync(path, '{bad');
    await new MemphisScheduler().tick();
    expect(archive.createBackup).not.toHaveBeenCalled();
    expect(loadTasks()[0].lastStatus).toBe('failed');
    expect(readFileSync(path, 'utf8')).toBe('{bad');
  });

  it('will not create an archive if the durable claim cannot be written', async () => {
    writeFileSync(join(root, 'state'), 'blocked by fixture file');
    await new MemphisScheduler().tick();
    expect(loadTasks()[0]).toMatchObject({
      lastStatus: 'failed',
      lastError: 'Backup status could not be persisted',
    });
    expect(archive.createBackup).not.toHaveBeenCalled();
  });

  it('rejects the malformed lastStatus fixture instead of treating it as never run', async () => {
    const [task] = loadTasks();
    const malformed = [{ ...task, lastStatus: 'done' }];
    writeFileSync(getSchedulerTasksPath(), JSON.stringify(malformed));
    await expect(new MemphisScheduler().tick()).rejects.toThrow('lastStatus');
    expect(() => saveTasks(malformed as (typeof task)[])).toThrow('lastStatus');
    expect(JSON.parse(readFileSync(getSchedulerTasksPath(), 'utf8'))).toEqual(malformed);
    expect(isValidSchedulerTaskTransition('done', 'running')).toBe(false);
    expect(isValidSchedulerTaskTransition('running', 'running')).toBe(false);
    expect(isValidSchedulerTaskTransition('success', 'failed')).toBe(false);
    expect(isValidSchedulerTaskTransition('failed', 'running')).toBe(true);
    expect(archive.createBackup).not.toHaveBeenCalled();
  });

  it('carries the occurrence through workers and rejects an expired queued lease', async () => {
    const workPollingService = {
      snapshot: () => ({ tokenReady: true }),
      enqueueWork: vi.fn(),
    };
    const scheduler = new MemphisScheduler(30_000, {
      executionTarget: 'workers',
      workPollingService: workPollingService as unknown as WorkPollingService,
    });
    await scheduler.tick();
    const old = parseScheduledTaskWorkPayload(
      workPollingService.enqueueWork.mock.calls[0][0].payload,
    )!;
    expect(old.scheduledFor).toBe(due);
    saveTasks([{ ...loadTasks()[0], leaseExpiresAt: now }]);
    await scheduler.tick();
    const current = parseScheduledTaskWorkPayload(
      workPollingService.enqueueWork.mock.calls[1][0].payload,
    )!;
    expect(await executeScheduledTaskWorkPayload(old)).toMatchObject({ status: 'skipped' });
    expect(archive.createBackup).not.toHaveBeenCalled();
    const result = await executeScheduledTaskWorkPayload(current);
    expect(result.success).toBe(true);
    expect(getScheduledBackupState().state.lastScheduledFor).toBe(due);
    await finalizeCompletedScheduledTaskWork({
      type: 'scheduler.execute',
      payload: current,
      result: { ...result, status: 'timed_out', success: false },
    } as WorkItemRecord);
    expect(loadTasks()[0]).toMatchObject({ lastStatus: 'timed_out', runCount: 1 });
  });
});
