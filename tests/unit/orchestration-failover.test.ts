/**
 * Provider auto-failover on stream timeout — tests for the cascade-walk
 * behavior in OrchestrationService.chat() added 2026-05-11.
 *
 * Operator hit MiniMax stream timeouts on long-context turns (88k tokens,
 * 45s timeout) and had to manually switch DEFAULT_PROVIDER in .env +
 * reload. This module asserts that timeouts trigger automatic retry on
 * the next-in-cascade provider for the SAME turn, with audit emission +
 * response stamp.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { ProviderName } from '../../src/core/types.js';
import { OrchestrationService } from '../../src/modules/orchestration/service.js';
import type { RuntimeProvider } from '../../src/providers/runtime.js';

function createMockProvider(
  name: ProviderName,
  chatImpl?: RuntimeProvider['chat'],
): RuntimeProvider {
  return {
    name,
    isConfigured: () => true,
    ...(name === 'ollama' ? { isLocalEndpoint: () => true } : {}),
    isAvailable: async () => true,
    listModels: async () => [`${name}-model`],
    defaultModel: () => `${name}-model`,
    healthCheck: async () => ({ name, ok: true }),
    chat:
      chatImpl ??
      vi.fn(async () => ({
        content: `${name} reply`,
        model: `${name}-model`,
        tokens: { prompt: 10, completion: 5, total: 15 },
      })),
    generate: vi.fn(async () => ({
      id: 'test-id',
      providerUsed: name,
      output: `${name} reply`,
      timingMs: 100,
    })),
  };
}

describe('OrchestrationService.chat() — provider auto-failover', () => {
  const messages = [{ role: 'user' as const, content: 'hello' }];

  afterEach(() => {
    delete process.env.MEMPHIS_PROVIDER_AUTO_FAILOVER;
  });

  it('returns primary response without failover when no error', async () => {
    const minimax = createMockProvider('minimax');
    const anthropic = createMockProvider('anthropic');
    const orchestration = new OrchestrationService({
      defaultProvider: 'minimax',
      providers: [minimax, anthropic],
      cascadeOrder: ['minimax', 'anthropic'],
    });
    const result = await orchestration.chat({ messages, provider: 'minimax' });
    expect(result.providerUsed).toBe('minimax');
    expect(result.output).toBe('minimax reply');
    expect(result.output).not.toMatch(/failover/);
    expect(anthropic.chat).not.toHaveBeenCalled();
  });

  it('cascades to next provider when primary times out', async () => {
    const minimax = createMockProvider(
      'minimax',
      vi.fn(async () => {
        throw new Error('Network Error: timed out reading response');
      }),
    );
    const anthropic = createMockProvider('anthropic');
    const orchestration = new OrchestrationService({
      defaultProvider: 'minimax',
      providers: [minimax, anthropic],
      cascadeOrder: ['minimax', 'anthropic'],
    });
    const result = await orchestration.chat({ messages, provider: 'minimax' });
    expect(result.providerUsed).toBe('anthropic');
    expect(result.output).toContain('anthropic reply');
    expect(result.output).toContain('failover from minimax/timeout');
    expect(minimax.chat).toHaveBeenCalledTimes(1);
    expect(anthropic.chat).toHaveBeenCalledTimes(1);
  });

  it('recognizes ECONNRESET as timeout-like', async () => {
    const minimax = createMockProvider(
      'minimax',
      vi.fn(async () => {
        const err = new Error('socket hang up') as NodeJS.ErrnoException;
        err.code = 'ECONNRESET';
        throw err;
      }),
    );
    const anthropic = createMockProvider('anthropic');
    const orchestration = new OrchestrationService({
      defaultProvider: 'minimax',
      providers: [minimax, anthropic],
      cascadeOrder: ['minimax', 'anthropic'],
    });
    const result = await orchestration.chat({ messages, provider: 'minimax' });
    expect(result.providerUsed).toBe('anthropic');
    expect(result.output).toContain('failover from minimax');
  });

  it('does NOT failover on non-timeout errors (auth, validation, 400)', async () => {
    const minimax = createMockProvider(
      'minimax',
      vi.fn(async () => {
        throw new Error('Invalid API key — 401 Unauthorized');
      }),
    );
    const anthropic = createMockProvider('anthropic');
    const orchestration = new OrchestrationService({
      defaultProvider: 'minimax',
      providers: [minimax, anthropic],
      cascadeOrder: ['minimax', 'anthropic'],
    });
    await expect(orchestration.chat({ messages, provider: 'minimax' })).rejects.toThrow(/401/);
    expect(anthropic.chat).not.toHaveBeenCalled();
  });

  it('walks full cascade until one succeeds', async () => {
    const minimax = createMockProvider(
      'minimax',
      vi.fn(async () => {
        throw new Error('timed out');
      }),
    );
    const anthropic = createMockProvider(
      'anthropic',
      vi.fn(async () => {
        throw new Error('socket hang up');
      }),
    );
    const ollama = createMockProvider('ollama');
    const orchestration = new OrchestrationService({
      defaultProvider: 'minimax',
      providers: [minimax, anthropic, ollama],
      cascadeOrder: ['minimax', 'anthropic', 'ollama'],
    });
    const result = await orchestration.chat({ messages, provider: 'minimax' });
    expect(result.providerUsed).toBe('ollama');
    // Stamp records the IMMEDIATELY preceding failure (anthropic), not minimax.
    // This matches the per-attempt "from" tracking — operator sees the latest
    // failover chain, audit log has the full trail.
    expect(result.output).toContain('failover from anthropic');
  });

  it('throws last error when entire cascade times out', async () => {
    const failingChat = vi.fn(async () => {
      throw new Error('connection timed out');
    });
    const minimax = createMockProvider('minimax', failingChat);
    const anthropic = createMockProvider('anthropic', failingChat);
    const orchestration = new OrchestrationService({
      defaultProvider: 'minimax',
      providers: [minimax, anthropic],
      cascadeOrder: ['minimax', 'anthropic'],
    });
    await expect(orchestration.chat({ messages, provider: 'minimax' })).rejects.toThrow(
      /timed out/,
    );
  });

  it('respects MEMPHIS_PROVIDER_AUTO_FAILOVER=0 — no cascade walk', async () => {
    process.env.MEMPHIS_PROVIDER_AUTO_FAILOVER = '0';
    const minimax = createMockProvider(
      'minimax',
      vi.fn(async () => {
        throw new Error('timed out');
      }),
    );
    const anthropic = createMockProvider('anthropic');
    const orchestration = new OrchestrationService({
      defaultProvider: 'minimax',
      providers: [minimax, anthropic],
      cascadeOrder: ['minimax', 'anthropic'],
    });
    await expect(orchestration.chat({ messages, provider: 'minimax' })).rejects.toThrow(
      /timed out/,
    );
    expect(anthropic.chat).not.toHaveBeenCalled();
  });
});

describe('OpenAI local-only failover', () => {
  const messages = [{ role: 'user' as const, content: 'short fixture question' }];
  afterEach(() => vi.unstubAllEnvs());

  it('uses loopback Ollama instead of a paid earlier candidate, with tools disabled', async () => {
    const { CodexProviderError } = await import('../../src/providers/openai-codex/client.js');
    vi.stubEnv('OLLAMA_URL', 'http://127.0.0.1:11434');
    vi.stubEnv('OLLAMA_NUM_CTX', '4096');
    const openai = createMockProvider(
      'openai',
      vi
        .fn()
        .mockRejectedValue(new CodexProviderError('CODEX_NETWORK_UNAVAILABLE_BEFORE_RESULT', true)),
    );
    const paid = createMockProvider('anthropic');
    const ollama = createMockProvider('ollama');
    const echo = createMockProvider('local-fallback');
    const orchestration = new OrchestrationService({
      defaultProvider: 'openai',
      providers: [openai, paid, ollama, echo],
      cascadeOrder: ['anthropic', 'ollama', 'local-fallback'],
    });
    const result = await orchestration.chat({
      messages,
      provider: 'openai',
      model: 'gpt-6-luna',
      systemPrompt: 'Use only actual facts.',
      tools: [{ name: 'fixture', description: 'fixture', inputSchema: {} }],
    });
    expect(result.providerUsed).toBe('ollama');
    expect(result.output).toContain('Tryb lokalny');
    expect(result.trace?.attempts).toMatchObject([
      { provider: 'openai', ok: false, viaFallback: false },
      { provider: 'ollama', ok: true, viaFallback: true },
    ]);
    expect(ollama.chat).toHaveBeenCalledWith(
      messages,
      expect.objectContaining({ model: 'ollama-model', maxTokens: 256 }),
    );
    expect(ollama.chat).toHaveBeenCalledWith(
      messages,
      expect.not.objectContaining({ tools: expect.anything() }),
    );
    expect(paid.chat).not.toHaveBeenCalled();
    expect(echo.chat).not.toHaveBeenCalled();
  });

  it('provider-only generate never tries the configured paid fallback after OpenAI failure', async () => {
    const { CodexProviderError } = await import('../../src/providers/openai-codex/client.js');
    vi.stubEnv('OLLAMA_URL', 'http://127.0.0.1:11434');
    vi.stubEnv('OLLAMA_NUM_CTX', '4096');
    const openai = createMockProvider('openai');
    openai.generate = vi.fn().mockRejectedValue(new CodexProviderError('CODEX_NO_CREDITS', true));
    const paid = createMockProvider('anthropic');
    const ollama = createMockProvider('ollama');
    const orchestration = new OrchestrationService({
      defaultProvider: 'openai',
      fallbackProvider: 'anthropic',
      providers: [openai, paid, ollama],
      cascadeOrder: ['anthropic', 'ollama'],
    });
    const result = await orchestration.generate({
      input: 'fixture question',
      provider: 'openai',
      model: 'gpt-6-luna',
      tools: [{ name: 'fixture', description: 'fixture', inputSchema: {} }],
    });
    expect(result.providerUsed).toBe('ollama');
    expect(result.output).toContain('Tryb lokalny');
    expect(ollama.generate).toHaveBeenCalledWith(
      expect.objectContaining({
        model: 'ollama-model',
        tools: undefined,
        options: expect.objectContaining({ maxTokens: 256 }),
      }),
    );
    expect(paid.generate).not.toHaveBeenCalled();
    openai.generate = vi.fn().mockRejectedValue(new CodexProviderError('CODEX_NO_CREDITS', false));
    await expect(
      orchestration.generate({ input: 'ambiguous', provider: 'openai' }),
    ).rejects.toMatchObject({ safeForLocalFallback: false });
    expect(ollama.generate).toHaveBeenCalledOnce();
    expect(paid.generate).not.toHaveBeenCalled();
  });

  it('refuses a previously remote bound adapter or proxy even if the configured URL looks local', async () => {
    const { CodexProviderError } = await import('../../src/providers/openai-codex/client.js');
    vi.stubEnv('OLLAMA_URL', 'http://127.0.0.1:11434');
    const openai = createMockProvider(
      'openai',
      vi
        .fn()
        .mockRejectedValue(new CodexProviderError('CODEX_NETWORK_UNAVAILABLE_BEFORE_RESULT', true)),
    );
    const remote = createMockProvider('ollama');
    remote.isLocalEndpoint = () => false;
    const orchestration = new OrchestrationService({
      defaultProvider: 'openai',
      providers: [openai, remote],
      cascadeOrder: ['ollama'],
    });
    await expect(orchestration.chat({ messages, provider: 'openai' })).rejects.toBeInstanceOf(
      CodexProviderError,
    );
    expect(remote.chat).not.toHaveBeenCalled();
    remote.isLocalEndpoint = () => true;
    vi.stubEnv('HTTP_PROXY', 'http://example.invalid:8080');
    await expect(orchestration.chat({ messages, provider: 'openai' })).rejects.toBeInstanceOf(
      CodexProviderError,
    );
    expect(remote.chat).not.toHaveBeenCalled();
  });

  it('does not retry partial/ambiguous errors or nonloopback configuration', async () => {
    const { CodexProviderError } = await import('../../src/providers/openai-codex/client.js');
    const local = createMockProvider('ollama');
    const paid = createMockProvider('anthropic');
    for (const [url, error] of [
      ['http://127.0.0.1:11434', new CodexProviderError('CODEX_NO_CREDITS', false)],
      ['http://127.0.0.1:11434', new CodexProviderError('CODEX_TURN_FAILED')],
      [
        'http://example.invalid:11434',
        new CodexProviderError('CODEX_NETWORK_UNAVAILABLE_BEFORE_RESULT', true),
      ],
    ] as const) {
      vi.stubEnv('OLLAMA_URL', url);
      const openai = createMockProvider('openai', vi.fn().mockRejectedValue(error));
      const orchestration = new OrchestrationService({
        defaultProvider: 'openai',
        providers: [openai, paid, local],
        cascadeOrder: ['anthropic', 'ollama'],
      });
      await expect(orchestration.chat({ messages, provider: 'openai' })).rejects.toBe(error);
    }
    expect(local.chat).not.toHaveBeenCalled();
    expect(paid.chat).not.toHaveBeenCalled();
  });
});
