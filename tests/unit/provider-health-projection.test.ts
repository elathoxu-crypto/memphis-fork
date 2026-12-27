import Fastify from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';

const resolveKey = vi.hoisted(() => vi.fn(() => 'SYNTHETIC_PROVIDER_KEY_DO_NOT_EXPORT'));
vi.mock('../../src/providers/index.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/providers/index.js')>()),
  resolveProviderKey: resolveKey,
}));
// The status route uses the real orchestration projection. Mock unrelated
// adapter/scheduler status inputs so this fixture never touches any vault or
// installed runtime state.
vi.mock('../../src/infra/storage/chain-adapter.js', () => ({ getChainAdapterStatus: () => ({}) }));
vi.mock('../../src/infra/storage/rust-vault-adapter.js', () => ({
  getRustVaultAdapterStatus: () => ({}),
}));
vi.mock('../../src/infra/storage/rust-embed-adapter.js', () => ({
  getRustEmbedAdapterStatus: () => ({}),
}));
vi.mock('../../src/infra/runtime/scheduler.js', () => ({
  getSchedulerRuntimeStatus: () => ({
    configuredTarget: 'local',
    effectiveTarget: 'local',
    running: false,
    tasks: { total: 0, enabled: 0, overdue: 0 },
  }),
}));
vi.mock('../../src/infra/runtime/local-worker-state.js', () => ({
  getLocalWorkerRuntimeStatus: () => ({}),
}));
vi.mock('../../src/infra/runtime/turn-telemetry.js', () => ({ snapshotTurnTelemetry: () => null }));

import type { LLMProvider } from '../../src/core/contracts/llm-provider.js';
import { AppError } from '../../src/core/errors.js';
import type { ProviderName } from '../../src/core/types.js';
import { envSchema } from '../../src/infra/config/schema.js';
import { registerHealthMetricsRoutes } from '../../src/infra/http/routes/health-metrics.js';
import { registerStatusRoute } from '../../src/infra/http/routes/status.js';
import { OrchestrationService } from '../../src/modules/orchestration/service.js';
import { DecentralizedLlmProvider } from '../../src/providers/decentralized-llm/adapter.js';
import { DecentralizedLlmClient } from '../../src/providers/decentralized-llm/client.js';
import type { Provider } from '../../src/providers/index.js';
import {
  adaptChatProvider,
  adaptGenerateProvider,
  type RuntimeProvider,
} from '../../src/providers/runtime.js';
import { SharedLlmProvider } from '../../src/providers/shared-llm/adapter.js';
import { SharedLlmClient } from '../../src/providers/shared-llm/client.js';

const sentinel = 'SYNTHETIC_PROVIDER_SECRET_73fd012_NOT_FOR_PUBLIC_STATUS';
const nestedSentinel = 'SYNTHETIC_NESTED_CAUSE_09e12f_NOT_FOR_PUBLIC_STATUS';
const rawFailure = () => new Error(sentinel, { cause: new Error(nestedSentinel) });

function chatProvider(overrides: Partial<Provider> = {}): Provider {
  return {
    name: 'openai',
    isConfigured: () => true,
    isAvailable: async () => true,
    listModels: async () => [],
    defaultModel: () => 'synthetic-model',
    chat: vi.fn(),
    ...overrides,
  };
}

function runtimeProvider(
  name: ProviderName,
  healthCheck: RuntimeProvider['healthCheck'],
): RuntimeProvider {
  return {
    name,
    isConfigured: () => true,
    isAvailable: async () => true,
    listModels: async () => [],
    defaultModel: () => 'synthetic-model',
    healthCheck,
    chat: vi.fn(),
    generate: vi.fn(),
  };
}

function expectNoSecret(value: unknown): void {
  const serialized = JSON.stringify(value);
  expect(serialized).not.toContain(sentinel);
  expect(serialized).not.toContain(nestedSentinel);
  expect(serialized).not.toContain('SYNTHETIC_PROVIDER_KEY_DO_NOT_EXPORT');
  expect(serialized).not.toContain('rawDetails');
}

afterEach(() => {
  vi.unstubAllGlobals();
  resolveKey.mockReset().mockReturnValue('SYNTHETIC_PROVIDER_KEY_DO_NOT_EXPORT');
});

describe('public provider health projection', () => {
  it('projects adapter exceptions from fixed codes, never raw messages, causes or strings', async () => {
    const typed = adaptChatProvider(
      chatProvider({
        isAvailable: async () => {
          throw new AppError(
            'PROVIDER_TIMEOUT',
            sentinel,
            504,
            { rawDetails: sentinel },
            nestedSentinel,
            rawFailure(),
          );
        },
      }),
    );
    const health = await typed.healthCheck();
    expect(health).toMatchObject({
      name: 'openai',
      ok: false,
      errorCode: 'PROVIDER_TIMEOUT',
      error: 'provider health check timed out',
    });
    expectNoSecret(health);
    const generic = adaptChatProvider(
      chatProvider({
        isAvailable: async () => {
          throw rawFailure();
        },
      }),
    );
    expect(await generic.healthCheck()).toMatchObject({
      ok: false,
      errorCode: 'PROVIDER_HEALTH_FAILED',
    });
    expectNoSecret(await generic.healthCheck());
    const unavailable = vi.fn(async () => true);
    const unconfigured = adaptChatProvider(
      chatProvider({ isConfigured: () => false, isAvailable: unavailable }),
    );
    expect(await unconfigured.healthCheck()).toMatchObject({
      ok: false,
      errorCode: 'PROVIDER_NOT_CONFIGURED',
    });
    expect(unavailable).not.toHaveBeenCalled();
  });

  it('reprojects legacy generate health without spreading additional fields', async () => {
    const legacy: LLMProvider = {
      name: 'local-fallback',
      healthCheck: vi.fn(async () => ({
        name: sentinel as ProviderName,
        ok: false,
        error: sentinel,
        rawDetails: nestedSentinel,
      })),
      generate: vi.fn(),
    };
    const adapter = adaptGenerateProvider(legacy);
    expect(await adapter.healthCheck()).toEqual({
      name: 'local-fallback',
      ok: false,
      errorCode: 'PROVIDER_HEALTH_FAILED',
      error: 'provider health check failed; cause not verified',
    });
    expectNoSecret(await adapter.healthCheck());
  });

  it.each([
    [
      'shared',
      () => new SharedLlmClient('http://synthetic.invalid', sentinel),
      (client: unknown) => new SharedLlmProvider(client as SharedLlmClient),
    ],
    [
      'decentralized',
      () => new DecentralizedLlmClient('http://synthetic.invalid', sentinel),
      (client: unknown) => new DecentralizedLlmProvider(client as DecentralizedLlmClient),
    ],
  ] as const)(
    'protects the %s health client and adapter while keeping observed HTTP status',
    async (_label, factory, adapt) => {
      const fetch = vi.fn().mockRejectedValue(rawFailure());
      vi.stubGlobal('fetch', fetch);
      const client = factory();
      const health = await client.healthCheck();
      expect(health).toMatchObject({ ok: false, errorCode: 'PROVIDER_HEALTH_FAILED' });
      expectNoSecret(health);
      expectNoSecret(await adapt(client).healthCheck());
      fetch.mockResolvedValue(new Response(JSON.stringify({ error: sentinel }), { status: 401 }));
      expect(await adapt(client).healthCheck()).toMatchObject({
        ok: false,
        errorCode: 'PROVIDER_AUTH_REJECTED',
        httpStatus: 401,
      });
      expectNoSecret(await adapt(client).healthCheck());
    },
  );

  it('returns only safe projected status through actual HTTP health and status routes', async () => {
    const orchestration = new OrchestrationService({
      defaultProvider: 'local-fallback',
      providers: [
        runtimeProvider('local-fallback', async () => ({
          name: sentinel as ProviderName,
          ok: true,
          latencyMs: 1,
          error: sentinel,
          rawDetails: nestedSentinel,
        })),
        runtimeProvider('ollama', async () => ({
          name: sentinel as ProviderName,
          ok: false,
          error: sentinel,
          latencyMs: 8,
          rawDetails: nestedSentinel,
        })),
        runtimeProvider('openai', () => {
          throw rawFailure();
        }),
        runtimeProvider('minimax', async () => {
          throw new AppError('PROVIDER_TIMEOUT', sentinel, 504, { rawDetails: nestedSentinel });
        }),
        runtimeProvider('shared-llm', async () => ({
          name: 'shared-llm',
          ok: false,
          error: 'HTTP_429',
          rawDetails: nestedSentinel,
        })),
      ],
    });
    const app = Fastify({ logger: false });
    try {
      registerHealthMetricsRoutes(app as never, {
        config: envSchema.parse({ DEFAULT_PROVIDER: 'local-fallback' }),
        orchestration,
        degradedReasons: [],
      });
      registerStatusRoute(app as never, { orchestration });
      for (const url of ['/v1/providers/health', '/api/status']) {
        const result = await app.inject({ method: 'GET', url });
        expect(result.statusCode, `${url}: ${result.body}`).toBe(200);
        const payload = result.json();
        expectNoSecret(payload);
        expect(payload.providers).toEqual(
          expect.arrayContaining([
            { name: 'local-fallback', ok: true, latencyMs: 1 },
            expect.objectContaining({
              name: 'ollama',
              ok: false,
              latencyMs: 8,
              errorCode: 'PROVIDER_HEALTH_FAILED',
            }),
            expect.objectContaining({
              name: 'openai',
              ok: false,
              errorCode: 'PROVIDER_HEALTH_FAILED',
            }),
            expect.objectContaining({
              name: 'minimax',
              ok: false,
              errorCode: 'PROVIDER_TIMEOUT',
              credentialState: 'present',
            }),
            expect.objectContaining({
              name: 'shared-llm',
              ok: false,
              errorCode: 'PROVIDER_RATE_LIMIT',
              httpStatus: 429,
              credentialState: 'present',
            }),
          ]),
        );
      }
      expect(resolveKey).not.toHaveBeenCalledWith('openai');
      expect(resolveKey).not.toHaveBeenCalledWith('ollama');
      expect(resolveKey).not.toHaveBeenCalledWith('local-fallback');
    } finally {
      await app.close();
    }
  });

  it('reports an unavailable credential observation without inventing a missing credential', async () => {
    resolveKey.mockImplementation(() => {
      throw rawFailure();
    });
    const orchestration = new OrchestrationService({
      defaultProvider: 'minimax',
      providers: [runtimeProvider('minimax', async () => ({ name: 'minimax', ok: true }))],
    });
    const health = await orchestration.providersHealth();
    expect(health[0]).toMatchObject({
      name: 'minimax',
      ok: true,
      errorCode: 'PROVIDER_CREDENTIAL_STATUS_UNAVAILABLE',
    });
    expect(health[0]).not.toHaveProperty('credentialState');
    expectNoSecret(health);
  });
});
