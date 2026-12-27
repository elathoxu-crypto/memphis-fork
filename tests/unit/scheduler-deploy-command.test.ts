import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { getUserServiceStatusMock, resolveRuntimeRootMock, runDeployPipelineMock, spawnMock } =
  vi.hoisted(() => ({
    getUserServiceStatusMock: vi.fn(),
    resolveRuntimeRootMock: vi.fn(),
    runDeployPipelineMock: vi.fn(),
    spawnMock: vi.fn(),
  }));

vi.mock('node:child_process', () => ({
  spawn: spawnMock,
}));

vi.mock('../../src/infra/deploy/pipeline.js', () => ({
  runDeployPipeline: runDeployPipelineMock,
}));

vi.mock('../../src/infra/runtime/user-service.js', () => ({
  getUserServiceStatus: getUserServiceStatusMock,
  resolveRuntimeRoot: resolveRuntimeRootMock,
}));

import { executeCommand } from '../../src/infra/runtime/scheduler.js';

describe('scheduler git-pull-build command', () => {
  beforeEach(() => {
    spawnMock.mockReset();
    runDeployPipelineMock.mockReset();
    resolveRuntimeRootMock.mockReset();
    getUserServiceStatusMock.mockReset();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('blocks before git pull, root or service inspection, or the shared deploy pipeline', async () => {
    const result = await executeCommand(
      { type: 'git-pull-build' },
      { taskId: 'task-git-pull-build' },
    );
    expect(result).toMatchObject({
      taskId: 'task-git-pull-build',
      success: false,
      output: expect.stringContaining('transactional rollback'),
      error: expect.stringContaining('transactional rollback'),
    });
    expect(spawnMock).not.toHaveBeenCalled();
    expect(resolveRuntimeRootMock).not.toHaveBeenCalled();
    expect(getUserServiceStatusMock).not.toHaveBeenCalled();
    expect(runDeployPipelineMock).not.toHaveBeenCalled();
  });
});
