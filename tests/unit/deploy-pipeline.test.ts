import { afterEach, describe, expect, it, vi } from 'vitest';

import { runDeployPipeline, type DeployPipelineDeps } from '../../src/infra/deploy/pipeline.js';

function serviceStatus(detail = 'installed and active') {
  return {
    name: 'memphis.service',
    available: true,
    installed: true,
    enabled: true,
    active: true,
    unitPath: '/tmp/memphis.service',
    runtimeRoot: '/repo',
    execStart: 'node dist/infra/cli/index.js serve',
    pathEnv: '/usr/bin',
    detail,
  };
}

function doctorReport(ok = true) {
  return {
    ok,
    checks: [],
    summary: {
      total: 1,
      pass: ok ? 1 : 0,
      warn: 0,
      fail: ok ? 0 : 1,
      requiredFailures: ok ? 0 : 1,
    },
    repairs: [],
    repairStatus: ok ? 'healthy' : 'degraded-manual',
    repairable: !ok,
    recommendedAction: ok ? 'none' : 'Run memphis doctor --fix',
    firstRunPlan: {
      ready: ok,
      status: ok ? 'ready' : 'manual-intervention',
      steps: [],
      notes: [],
      envPatches: {},
      generatedAt: '2026-04-08T00:00:00.000Z',
    },
  } as never;
}

function healthPayload(status: 'healthy' | 'unhealthy' = 'healthy') {
  return {
    status,
    repairable: status !== 'healthy',
    recommendedAction: status === 'healthy' ? 'none' : 'repair runtime',
    checks: {},
    runtime: {},
    surfacePolicies: [],
    latestTurnTelemetry: [],
    version: '1.3.0',
    uptime_seconds: 42,
  } as never;
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('deploy pipeline', () => {
  it('runs test, build, restart, and health checks for local-service deploys', async () => {
    const runCommand = vi
      .fn()
      .mockReturnValueOnce({
        ok: true,
        command: 'npm run lint',
        output: 'lint ok',
        durationMs: 12,
        exitCode: 0,
      })
      .mockReturnValueOnce({
        ok: true,
        command: 'npm run build',
        output: 'build ok',
        durationMs: 18,
        exitCode: 0,
      });
    const restartService = vi.fn().mockReturnValue(serviceStatus());

    const result = await runDeployPipeline(
      {
        action: 'run',
        profile: 'local-service',
        testSuite: 'lint',
        healthUrl: 'http://127.0.0.1:3000/health',
      },
      {
        runtimeRoot: '/repo',
        rawEnv: { HOST: '127.0.0.1', PORT: '3000' },
        runCommand,
        rollbackCapability: 'transactional',
        createSnapshot: vi.fn().mockResolvedValue('snap-1'),
        rollbackSnapshot: vi.fn().mockResolvedValue({ success: true, snapshotId: 'snap-1' }),
        getServiceStatus: vi.fn().mockReturnValue(serviceStatus()),
        restartService,
        runDoctor: vi.fn().mockResolvedValue(doctorReport()),
        runHealth: vi.fn().mockResolvedValue(healthPayload()),
        probeUrl: vi.fn().mockResolvedValue({
          url: 'http://127.0.0.1:3000/health',
          ok: true,
          latencyMs: 4,
          statusCode: 200,
        }),
      },
    );

    expect(result.success).toBe(true);
    expect(result.snapshotId).toBe('snap-1');
    expect(result.test?.command).toBe('npm run lint');
    expect(result.build?.command).toBe('npm run build');
    expect(result.deploy?.command).toBe('systemctl --user restart memphis.service');
    expect(result.health?.ok).toBe(true);
    expect(restartService).toHaveBeenCalledTimes(1);
  });

  it('rolls back the snapshot when the build step fails', async () => {
    const rollbackSnapshot = vi.fn().mockResolvedValue({
      success: true,
      snapshotId: 'snap-2',
    });
    const restartService = vi.fn().mockReturnValue(serviceStatus());

    const result = await runDeployPipeline(
      {
        action: 'run',
        profile: 'local-service',
      },
      {
        runtimeRoot: '/repo',
        rawEnv: { HOST: '127.0.0.1', PORT: '3000' },
        runCommand: vi
          .fn()
          .mockReturnValueOnce({
            ok: true,
            command: 'npx vitest run',
            output: 'tests ok',
            durationMs: 10,
            exitCode: 0,
          })
          .mockReturnValueOnce({
            ok: false,
            command: 'npm run build',
            output: 'build failed',
            durationMs: 14,
            exitCode: 1,
          }),
        rollbackCapability: 'transactional',
        createSnapshot: vi.fn().mockResolvedValue('snap-2'),
        rollbackSnapshot,
        getServiceStatus: vi.fn().mockReturnValue(serviceStatus()),
        restartService,
      },
    );

    expect(result.success).toBe(false);
    expect(result.error).toBe('build failed');
    expect(result.rollback).toMatchObject({
      attempted: true,
      snapshotId: 'snap-2',
      success: true,
    });
    expect(rollbackSnapshot).toHaveBeenCalledWith('snap-2');
    expect(restartService).toHaveBeenCalledTimes(1);
    expect(rollbackSnapshot.mock.invocationCallOrder[0]).toBeLessThan(
      restartService.mock.invocationCallOrder[0],
    );
  });

  it('skips implicit HTTP probes for build-only health checks', async () => {
    const probeUrl = vi.fn();

    const result = await runDeployPipeline(
      {
        action: 'health',
        profile: 'build-only',
      },
      {
        runtimeRoot: '/repo',
        rawEnv: { HOST: '127.0.0.1', PORT: '3000' },
        runDoctor: vi.fn().mockResolvedValue(doctorReport()),
        runHealth: vi.fn().mockResolvedValue(healthPayload()),
        getServiceStatus: vi.fn().mockReturnValue(serviceStatus()),
        probeUrl,
      },
    );

    expect(result.success).toBe(true);
    expect(result.plan.healthUrls).toEqual([]);
    expect(result.health?.httpChecks).toEqual([]);
    expect(probeUrl).not.toHaveBeenCalled();
  });

  it('fails fast when custom deploy profile has no deploy command', async () => {
    const result = await runDeployPipeline(
      {
        action: 'run',
        profile: 'custom',
      },
      {
        runtimeRoot: '/repo',
        rawEnv: { HOST: '127.0.0.1', PORT: '3000' },
        runCommand: vi
          .fn()
          .mockReturnValueOnce({
            ok: true,
            command: 'npx vitest run',
            output: 'tests ok',
            durationMs: 8,
            exitCode: 0,
          })
          .mockReturnValueOnce({
            ok: true,
            command: 'npm run build',
            output: 'build ok',
            durationMs: 9,
            exitCode: 0,
          }),
        rollbackCapability: 'transactional',
        createSnapshot: vi.fn().mockResolvedValue('snap-3'),
        rollbackSnapshot: vi.fn().mockResolvedValue({
          success: true,
          snapshotId: 'snap-3',
        }),
        getServiceStatus: vi.fn().mockReturnValue(serviceStatus()),
      },
    );

    expect(result.success).toBe(false);
    expect(result.error).toBe('custom deploy profile requires deployCommand');
    expect(result.rollback?.attempted).toBe(false);
    expect(result.snapshotId).toBeUndefined();
  });
});

function isolatedDeployDeps() {
  const ordinaryStep = { ok: true, command: 'fixture-only', output: '', durationMs: 1 };
  const deps = {
    runtimeRoot: '/synthetic-private-checkout',
    rawEnv: { HOST: '127.0.0.1', PORT: '3000' },
    rollbackCapability: 'transactional' as const,
    runCommand: vi.fn().mockReturnValue(ordinaryStep),
    createSnapshot: vi.fn().mockResolvedValue('fixture-snap'),
    rollbackSnapshot: vi.fn().mockResolvedValue({ success: true, snapshotId: 'fixture-snap' }),
    listSnapshots: vi.fn().mockResolvedValue([
      {
        id: 'fixture-snap',
        timestamp: 0,
        description: 'fixture',
        version: 'test',
      },
    ]),
    getServiceStatus: vi.fn().mockReturnValue(serviceStatus()),
    restartService: vi.fn().mockReturnValue(serviceStatus()),
    runDoctor: vi.fn().mockResolvedValue(doctorReport()),
    runHealth: vi.fn().mockResolvedValue(healthPayload()),
    probeUrl: vi.fn().mockResolvedValue({ url: 'http://127.0.0.1:3000/health', ok: true }),
  } satisfies DeployPipelineDeps;
  return deps;
}

function expectNoEffects(deps: ReturnType<typeof isolatedDeployDeps>) {
  for (const effect of [
    deps.runCommand,
    deps.createSnapshot,
    deps.rollbackSnapshot,
    deps.listSnapshots,
    deps.getServiceStatus,
    deps.restartService,
    deps.runDoctor,
    deps.runHealth,
    deps.probeUrl,
  ])
    expect(effect).not.toHaveBeenCalled();
}

describe('transactional deployment safety gate', () => {
  it.each(['local-service', 'build-only', 'custom'] as const)(
    'blocks real %s deployment before snapshots, commands, service or network without explicit adapter capability',
    async (profile) => {
      const fixture = isolatedDeployDeps();
      const result = await runDeployPipeline(
        { action: 'run', profile, deployCommand: 'fixture' },
        {
          ...fixture,
          rollbackCapability: undefined,
          // Environment values and a callback by themselves cannot unhold execution.
          rawEnv: { ...fixture.rawEnv, MEMPHIS_DEPLOY_ROLLBACK_CAPABILITY: 'transactional' },
        },
      );
      expect(result).toMatchObject({
        success: false,
        dryRun: false,
        error: expect.stringContaining('transactional rollback'),
        rollback: { attempted: false, success: false, serviceRestarted: false },
      });
      expectNoEffects(fixture);
    },
  );

  it('refuses incomplete programmatic adapters and unconfirmed snapshot before any command', async () => {
    const incomplete = isolatedDeployDeps();
    const result = await runDeployPipeline(
      { action: 'run' },
      { ...incomplete, rollbackSnapshot: undefined },
    );
    expect(result.success).toBe(false);
    expectNoEffects(incomplete);
    const unconfirmed = isolatedDeployDeps();
    unconfirmed.createSnapshot.mockResolvedValue('');
    const refused = await runDeployPipeline({ action: 'run' }, unconfirmed);
    expect(refused.error).toContain('Snapshot creation was not confirmed');
    expect(unconfirmed.runCommand).not.toHaveBeenCalled();
    expect(unconfirmed.restartService).not.toHaveBeenCalled();
    expect(unconfirmed.rollbackSnapshot).not.toHaveBeenCalled();
  });

  it('blocks explicit rollback before listing snapshots or touching service without adapter', async () => {
    const fixture = isolatedDeployDeps();
    const result = await runDeployPipeline(
      { action: 'rollback' },
      { ...fixture, rollbackCapability: undefined },
    );
    expect(result.success).toBe(false);
    expect(result.rollback?.attempted).toBe(false);
    expectNoEffects(fixture);
  });

  it.each(['run', 'rollback', 'health'] as const)(
    'dry-run %s is plan-only, with no side effects',
    async (action) => {
      const fixture = isolatedDeployDeps();
      const result = await runDeployPipeline(
        { action, dryRun: true, rollbackIndex: 2 },
        {
          ...fixture,
          rollbackCapability: undefined,
        },
      );
      expect(result).toMatchObject({ success: true, dryRun: true, service: null });
      expect(result.snapshotId).toBeUndefined();
      if (action !== 'health') {
        expect(result.plan.executionBlockedReason).toContain('transactional rollback');
        expect(result.rollback?.attempted).toBe(false);
      }
      if (action === 'rollback') expect(result.plan.rollbackIndex).toBe(2);
      expectNoEffects(fixture);
    },
  );

  it.each(['false', 'throw', 'wrong-snapshot'] as const)(
    'failure rollback (%s) cannot restart the service',
    async (kind) => {
      const fixture = isolatedDeployDeps();
      fixture.runCommand.mockReturnValueOnce({
        ok: false,
        command: 'fixture-test',
        output: '',
        durationMs: 1,
      });
      if (kind === 'throw')
        fixture.rollbackSnapshot.mockRejectedValue(new Error('synthetic-private-error'));
      else if (kind === 'wrong-snapshot')
        fixture.rollbackSnapshot.mockResolvedValue({ success: true, snapshotId: 'different' });
      else
        fixture.rollbackSnapshot.mockResolvedValue({
          success: false,
          error: 'synthetic-private-error',
        });
      const result = await runDeployPipeline({ action: 'run' }, fixture);
      expect(result).toMatchObject({
        success: false,
        error: 'test gate failed',
        rollback: { attempted: true, success: false, serviceRestarted: false },
      });
      expect(result.rollback?.error).toContain('no rollback-triggered service restart');
      expect(JSON.stringify(result)).not.toContain('synthetic-private-error');
      expect(fixture.rollbackSnapshot).toHaveBeenCalledWith('fixture-snap');
      expect(fixture.restartService).not.toHaveBeenCalled();
      expect(fixture.getServiceStatus).not.toHaveBeenCalled();
    },
  );

  it('does not perform a second restart when post-deploy health fails and rollback is unconfirmed', async () => {
    const fixture = isolatedDeployDeps();
    fixture.runHealth.mockResolvedValue(healthPayload('unhealthy'));
    fixture.rollbackSnapshot.mockResolvedValue({ success: false });
    const result = await runDeployPipeline({ action: 'run' }, fixture);
    expect(result).toMatchObject({
      success: false,
      error: 'post-deploy health checks failed',
      rollback: { attempted: true, success: false, serviceRestarted: false },
    });
    expect(result.rollback?.error).toContain('no rollback-triggered service restart');
    expect(fixture.rollbackSnapshot).toHaveBeenCalledWith('fixture-snap');
    // The deploy step already restarted the synthetic service. The failed
    // rollback must not restart it again or claim the initial restart did not occur.
    expect(fixture.restartService).toHaveBeenCalledTimes(1);
    expect(fixture.restartService.mock.invocationCallOrder[0]).toBeLessThan(
      fixture.rollbackSnapshot.mock.invocationCallOrder[0],
    );
  });

  it.each(['false', 'throw', 'wrong-snapshot'] as const)(
    'explicit rollback (%s) cannot restart or probe health',
    async (kind) => {
      const fixture = isolatedDeployDeps();
      if (kind === 'throw')
        fixture.rollbackSnapshot.mockRejectedValue(new Error('synthetic-private-error'));
      else if (kind === 'wrong-snapshot')
        fixture.rollbackSnapshot.mockResolvedValue({ success: true, snapshotId: 'different' });
      else
        fixture.rollbackSnapshot.mockResolvedValue({
          success: false,
          error: 'synthetic-private-error',
        });
      const result = await runDeployPipeline({ action: 'rollback' }, fixture);
      expect(result).toMatchObject({
        success: false,
        rollback: { attempted: true, success: false, serviceRestarted: false },
      });
      expect(result.error).toContain('no rollback-triggered service restart');
      expect(JSON.stringify(result)).not.toContain('synthetic-private-error');
      expect(fixture.restartService).not.toHaveBeenCalled();
      expect(fixture.getServiceStatus).not.toHaveBeenCalled();
      expect(fixture.probeUrl).not.toHaveBeenCalled();
      expect(fixture.runHealth).not.toHaveBeenCalled();
    },
  );

  it('restarts only after successful matching explicit rollback', async () => {
    const fixture = isolatedDeployDeps();
    const result = await runDeployPipeline({ action: 'rollback' }, fixture);
    expect(result).toMatchObject({
      success: true,
      rollback: { attempted: true, success: true, serviceRestarted: true },
    });
    expect(fixture.rollbackSnapshot).toHaveBeenCalledWith('fixture-snap');
    expect(fixture.rollbackSnapshot.mock.invocationCallOrder[0]).toBeLessThan(
      fixture.restartService.mock.invocationCallOrder[0],
    );
    expect(fixture.restartService).toHaveBeenCalledTimes(1);
  });

  it('reports explicit successful restore but failed restart accurately', async () => {
    const fixture = isolatedDeployDeps();
    fixture.restartService.mockImplementation(() => {
      throw new Error('synthetic-private-error');
    });
    const result = await runDeployPipeline({ action: 'rollback' }, fixture);
    expect(result).toMatchObject({
      success: false,
      rollback: { attempted: true, success: true, serviceRestarted: false },
      error: 'Rollback was confirmed, but the service restart failed.',
    });
    expect(fixture.runHealth).not.toHaveBeenCalled();
  });

  it('preserves isolated synthetic build-only flow with explicit adapter and no service restart', async () => {
    const fixture = isolatedDeployDeps();
    const result = await runDeployPipeline({ action: 'run', profile: 'build-only' }, fixture);
    expect(result).toMatchObject({
      success: true,
      deploy: { skipped: true },
      rollback: { attempted: false },
    });
    expect(fixture.runCommand).toHaveBeenCalledTimes(2);
    expect(fixture.restartService).not.toHaveBeenCalled();
    expect(fixture.probeUrl).not.toHaveBeenCalled();
  });
});
