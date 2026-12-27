import { describe, expect, it, vi } from 'vitest';

const runTurn = vi.hoisted(() => vi.fn());
vi.mock('../../src/gateway/turn-runtime.js', () => ({ runTurnRuntime: runTurn }));

import { AppError } from '../../src/core/errors.js';
import { runChatTurn } from '../../src/infra/cli/chat-turn.js';
import { CodexProviderError } from '../../src/providers/openai-codex/client.js';
import type { RuntimeProvider } from '../../src/providers/runtime.js';

const sentinel = 'SYNTHETIC_RAW_CLI_SECRET_NOT_FOR_OUTPUT';
const provider: RuntimeProvider = {
  name: 'openai',
  isConfigured: () => true,
  isAvailable: async () => true,
  listModels: async () => [],
  defaultModel: () => 'synthetic-model',
  healthCheck: async () => ({ name: 'openai', ok: true }),
  chat: vi.fn(),
  generate: vi.fn(),
};

describe('CLI chat result error boundary', () => {
  it('keeps actionable fixed error codes without exposing raw message or nested cause', async () => {
    runTurn.mockRejectedValueOnce(
      new AppError(
        'PROVIDER_TIMEOUT',
        sentinel,
        504,
        { nested: sentinel },
        sentinel,
        new Error(sentinel),
      ),
    );
    const result = await runChatTurn({ provider, messages: [] }, 'synthetic question');
    expect(result.output).toBe('error: [PROVIDER_TIMEOUT] The provider request timed out.');
    expect(JSON.stringify(result)).not.toContain(sentinel);
  });

  it('reconstructs the documented Codex reason rather than passing mutable exception text', async () => {
    const failure = new CodexProviderError('CODEX_NO_CREDITS_PREFLIGHT', true);
    failure.message = sentinel;
    runTurn.mockRejectedValueOnce(failure);
    const result = await runChatTurn({ provider, messages: [] }, 'synthetic question');
    expect(result.output).toContain('[CODEX_NO_CREDITS_PREFLIGHT]');
    expect(result.output).toContain('exhausted credits');
    expect(JSON.stringify(result)).not.toContain(sentinel);
  });

  it('fails generically for unknown throw values or a throwing model accessor', async () => {
    runTurn.mockRejectedValueOnce({
      raw: sentinel,
      toString: () => {
        throw new Error(sentinel);
      },
    });
    const result = await runChatTurn(
      {
        provider: {
          ...provider,
          defaultModel: () => {
            throw new Error(sentinel);
          },
        },
        messages: [],
      },
      'synthetic question',
    );
    expect(result).toMatchObject({
      model: 'unknown',
      output: 'error: [INTERNAL_ERROR] The operation failed; cause not verified.',
    });
    expect(JSON.stringify(result)).not.toContain(sentinel);
  });
});
