import { describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  inspectCredential: vi.fn(),
  probeCredential: vi.fn(),
  probeProvider: vi.fn(),
}));
vi.mock('../../src/providers/diagnostics.js', () => mocks);

import { apiAuthPolicy } from '../../src/infra/http/auth-policy.js';
import { registerProviderDiagnosticRoutes } from '../../src/infra/http/routes/provider-diagnostics.js';

type Handler = (request: Record<string, unknown>, reply: unknown) => unknown;

function makeApp() {
  const routes = new Map<string, Handler>();
  return {
    get(path: string, handler: Handler) {
      routes.set(`GET ${path}`, handler);
    },
    post(path: string, handler: Handler) {
      routes.set(`POST ${path}`, handler);
    },
    async call(method: string, path: string, request: Record<string, unknown>) {
      const handler = routes.get(`${method} ${path}`);
      if (!handler) throw new Error(`no route ${method} ${path}`);
      let statusCode = 200;
      const reply = {
        status(code: number) {
          statusCode = code;
          return {
            send(payload: unknown) {
              return { statusCode, payload };
            },
          };
        },
      };
      const result = await handler({ ip: '127.0.0.1', ...request }, reply);
      return result ?? { statusCode };
    },
  };
}

const fixedDto = {
  schemaVersion: 1,
  operation: 'credential.inspect',
  requestId: 'req-fixed',
  provider: 'minimax',
  credentialSource: 'plaintext',
  credentialState: 'present',
  outcome: 'configured',
  verification: {
    level: 'configuration',
    status: 'passed',
    checkedAt: '2026-12-22T00:00:00.000Z',
    durationMs: 1,
    cached: false,
    stale: false,
    freshUntil: '2026-12-22T00:05:00.000Z',
  },
};

describe('provider diagnostic HTTP routes (S3.7)', () => {
  it('requires authentication for all diagnostic endpoints', () => {
    const policy = new Map(apiAuthPolicy.map((entry) => [`${entry.method} ${entry.path}`, entry]));
    expect(policy.get('GET /v1/providers/inspect')?.requiresAuth).toBe(true);
    expect(policy.get('POST /v1/providers/credential-probe')?.requiresAuth).toBe(true);
    expect(policy.get('POST /v1/providers/probe')?.requiresAuth).toBe(true);
  });

  it('wires inspect without decrypting or calling the provider', async () => {
    mocks.inspectCredential.mockReturnValue(fixedDto);
    const app = makeApp();
    registerProviderDiagnosticRoutes(app as never);

    const result = await app.call('GET', '/v1/providers/inspect', {
      query: { provider: '  MINIMAX ' },
    });
    expect(mocks.inspectCredential).toHaveBeenCalledWith('minimax', process.env);
    expect(result).toEqual(fixedDto);
  });

  it('wires local credential-probe and remote provider-probe with fixed DTOs', async () => {
    const localDto = {
      ...fixedDto,
      operation: 'credential.probe',
      credentialSource: 'vault',
      credentialState: 'decryptable',
      outcome: 'usable',
      verification: { ...fixedDto.verification, level: 'local-decryption' },
    };
    const remoteDto = {
      ...fixedDto,
      operation: 'provider.probe',
      outcome: 'generated',
      verification: { ...fixedDto.verification, level: 'generation' },
    };
    mocks.probeCredential.mockResolvedValue(localDto);
    mocks.probeProvider.mockResolvedValue(remoteDto);
    const app = makeApp();
    registerProviderDiagnosticRoutes(app as never);

    await expect(
      app.call('POST', '/v1/providers/credential-probe', { body: { provider: 'minimax' } }),
    ).resolves.toEqual(localDto);
    await expect(
      app.call('POST', '/v1/providers/probe', { body: { provider: 'anthropic' } }),
    ).resolves.toEqual(remoteDto);
    expect(mocks.probeCredential).toHaveBeenCalledWith('minimax', {}, process.env);
    expect(mocks.probeProvider).toHaveBeenCalledWith('anthropic', {}, process.env);
  });

  it('rejects missing or malformed provider arguments with fixed errors', async () => {
    mocks.probeProvider.mockClear();
    const app = makeApp();
    registerProviderDiagnosticRoutes(app as never);
    expect(await app.call('GET', '/v1/providers/inspect', { query: {} })).toMatchObject({
      statusCode: 400,
      payload: { ok: false, code: 'VALIDATION_ERROR' },
    });
    expect(
      await app.call('POST', '/v1/providers/probe', { body: { provider: '../secret' } }),
    ).toMatchObject({
      statusCode: 400,
      payload: { ok: false, code: 'VALIDATION_ERROR' },
    });
    expect(mocks.probeProvider).not.toHaveBeenCalled();
  });
});
