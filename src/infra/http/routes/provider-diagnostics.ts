import {
  inspectCredential,
  probeCredential,
  probeProvider,
} from '../../../providers/diagnostics.js';

type RouteReply = {
  status: (code: number) => { send: (payload: unknown) => unknown };
};

type RouteRequest = {
  body?: unknown;
  query?: unknown;
  ip?: string;
  id?: string;
};

type RouteApp = {
  get: (
    path: string,
    handler: (request: RouteRequest, reply: RouteReply) => Promise<unknown> | unknown,
  ) => unknown;
  post: (
    path: string,
    handler: (request: RouteRequest, reply: RouteReply) => Promise<unknown> | unknown,
  ) => unknown;
};

const PROVIDER_NAME_PATTERN = /^[a-z0-9][a-z0-9_-]{0,63}$/;

function parseProvider(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const provider = value.trim().toLowerCase();
  return PROVIDER_NAME_PATTERN.test(provider) ? provider : null;
}

/**
 * Safe credential/provider diagnostics (S3).
 *
 * All three endpoints return the fixed operation DTO. The provider argument
 * selects a configured adapter; no arbitrary URL, key or callback is accepted.
 * Responses are authenticated per apiAuthPolicy and the paid remote probe is
 * also rate-limited by the server's sensitive limiter.
 */
export function registerProviderDiagnosticRoutes(app: RouteApp): void {
  app.get('/v1/providers/inspect', (request, reply) => {
    const query = (request.query ?? {}) as { provider?: unknown };
    const provider = parseProvider(query.provider);
    if (!provider) {
      return reply.status(400).send({
        ok: false,
        error: 'provider query parameter is required',
        code: 'VALIDATION_ERROR',
      });
    }
    return inspectCredential(provider, process.env);
  });

  app.post('/v1/providers/credential-probe', async (request, reply) => {
    const body = (request.body ?? {}) as { provider?: unknown };
    const provider = parseProvider(body.provider);
    if (!provider) {
      return reply.status(400).send({
        ok: false,
        error: 'provider is required',
        code: 'VALIDATION_ERROR',
      });
    }
    return probeCredential(provider, {}, process.env);
  });

  app.post('/v1/providers/probe', async (request, reply) => {
    const body = (request.body ?? {}) as { provider?: unknown };
    const provider = parseProvider(body.provider);
    if (!provider) {
      return reply.status(400).send({
        ok: false,
        error: 'provider is required',
        code: 'VALIDATION_ERROR',
      });
    }
    return probeProvider(provider, {}, process.env);
  });
}
