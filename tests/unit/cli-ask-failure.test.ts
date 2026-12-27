import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { runChatTurnMock } = vi.hoisted(() => ({
  runChatTurnMock: vi.fn(),
}));

vi.mock('../../src/infra/cli/chat-turn.js', () => ({
  runChatTurn: runChatTurnMock,
}));

import { appendAskSessionTurn, readAskSession } from '../../src/core/ask-session-store.js';
import {
  runAskSessionTurn,
  type AskSessionRuntime,
} from '../../src/infra/cli/utils/ask-session.js';

const failure = {
  code: 'VALIDATION_ERROR',
  message: 'The request could not be validated.',
};

function captureStdout(): { output: () => string; restore: () => void } {
  let captured = '';
  const streamSpy = vi.spyOn(process.stdout, 'write').mockImplementation(((
    chunk: string | Uint8Array,
  ) => {
    captured += String(chunk);
    return true;
  }) as typeof process.stdout.write);
  const consoleSpy = vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
    captured += args.map(String).join(' ') + '\n';
  });
  return {
    output: () => captured,
    restore: () => {
      streamSpy.mockRestore();
      consoleSpy.mockRestore();
    },
  };
}

function makeRuntime(): AskSessionRuntime {
  return {
    provider: {
      name: 'ollama',
      defaultModel: () => 'qwen2.5-coder:3b',
    },
    userId: 'cli:test',
  } as unknown as AskSessionRuntime;
}

describe('CLI ask --session failure projection', () => {
  let savedExitCode: typeof process.exitCode;
  let tempDirs: string[] = [];

  beforeEach(() => {
    savedExitCode = process.exitCode;
    process.exitCode = undefined;
    tempDirs = [];
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    process.exitCode = savedExitCode;
    for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
    tempDirs = [];
    vi.restoreAllMocks();
    runChatTurnMock.mockReset();
  });

  function useSessionsDir(): string {
    const dir = mkdtempSync(join(tmpdir(), 'memphis-cli-ask-failure-'));
    tempDirs.push(dir);
    vi.stubEnv('ASK_SESSIONS_DIR', dir);
    return dir;
  }

  it('prints structured failure with exit code 1 and leaves session history unchanged', async () => {
    useSessionsDir();
    const stdout = captureStdout();
    const session = 'failure';
    appendAskSessionTurn(
      session,
      {
        timestamp: '2026-01-01T00:00:00.000Z',
        role: 'user',
        content: 'earlier question',
        tokens: 2,
      },
      process.env,
    );
    const historyBefore = readAskSession(session, process.env);
    runChatTurnMock.mockResolvedValue({
      provider: 'ollama',
      model: 'qwen2.5-coder:3b',
      timingMs: 9,
      output: 'error: [VALIDATION_ERROR] The request could not be validated.',
      failure,
    });

    await runAskSessionTurn({
      session,
      rawInput: 'request refused before the model',
      json: true,
      tui: false,
      runtime: makeRuntime(),
    });

    const payload = JSON.parse(stdout.output());
    expect(payload).toEqual({
      ok: false,
      error: {
        code: 'VALIDATION_ERROR',
        message: 'The request could not be validated.',
      },
      session,
    });
    expect(payload).not.toHaveProperty('providerUsed');
    expect(payload).not.toHaveProperty('output');
    expect(stdout.output()).not.toContain('providerUsed');
    expect(process.exitCode).toBe(1);
    expect(readAskSession(session, process.env)).toEqual(historyBefore);
    expect(historyBefore).toHaveLength(1);
  });

  it('treats a model reply starting with "error:" but without failure as success', async () => {
    useSessionsDir();
    const stdout = captureStdout();
    const session = 'prefix';
    const output = 'error: this is an ordinary model reply, not a runtime failure';
    runChatTurnMock.mockResolvedValue({
      provider: 'ollama',
      model: 'qwen2.5-coder:3b',
      timingMs: 5,
      output,
    });

    await runAskSessionTurn({
      session,
      rawInput: 'hello',
      json: true,
      tui: false,
      runtime: makeRuntime(),
    });

    const payload = JSON.parse(stdout.output());
    expect(payload.providerUsed).toBe('ollama');
    expect(payload.output).toBe(output);
    expect(payload.session).toBe(session);
    expect(payload.error).toBeUndefined();
    expect(payload.ok).not.toBe(false);
    expect(process.exitCode ?? 0).toBe(0);
    const turns = readAskSession(session, process.env);
    expect(turns.map((turn) => turn.role)).toEqual(['user', 'assistant']);
    expect(turns[1]?.content).toBe(output);
  });
});
