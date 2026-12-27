import { rmSync } from 'node:fs';
import { resolve } from 'node:path';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import Fastify from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createRuntimeHealthTools } from '../../src/gateway/tool-executor/domains/runtime-health-tools.js';
import { registerProviderDiagnosticRoutes } from '../../src/infra/http/routes/provider-diagnostics.js';
import { createMemphisMcpServer } from '../../src/mcp/server.js';
import type { SoulManifest } from '../../src/soul/types.js';
import { createIsolatedTestRuntime } from '../helpers/isolated-runtime.js';

let root: string;
let env: NodeJS.ProcessEnv;
let savedKey: string | undefined;
const fixtureKey = 'synthetic-probe-cancellation-fixture-only';
const manifest: SoulManifest = {
  schemaVersion: 1,
  generatedAt: new Date().toISOString(),
  identity: {
    agentName: 'probe-test',
    ownerName: 'test',
    runtimeMode: 'test',
    createdAt: new Date().toISOString(),
  },
  capabilities: { tools: [], chains: [], channels: [], providers: [], rustBridge: false },
  boundaries: {
    tier0: { auth: 'none', scope: 'test' },
    tier1: { auth: 'none', scope: 'test' },
    tier2: { auth: 'none', scope: 'test' },
  },
  evolution: {
    autoApproveReflections: true,
    requirePassphraseForTier2: false,
    snapshotBeforeEvolution: false,
  },
  mode: 'quiet',
  trustRules: [{ tool: '*', autoApprove: true, addedAt: new Date().toISOString() }],
};

beforeEach(() => {
  const runtime = createIsolatedTestRuntime(process.env, resolve('.'));
  root = runtime.root;
  env = { ...runtime.env, DEEPSEEK_API_KEY: fixtureKey };
  savedKey = process.env.DEEPSEEK_API_KEY;
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => {
      throw new Error('Unmocked network forbidden');
    }),
  );
});
afterEach(() => {
  vi.unstubAllGlobals();
  if (savedKey === undefined) delete process.env.DEEPSEEK_API_KEY;
  else process.env.DEEPSEEK_API_KEY = savedKey;
  rmSync(root, { recursive: true, force: true });
});

function stalledBody() {
  let started!: () => void;
  const reading = new Promise<void>((done) => {
    started = done;
  });
  const cancelled = vi.fn();
  const stream = new ReadableStream<Uint8Array>(
    {
      pull() {
        started();
      },
      cancel: cancelled,
    },
    { highWaterMark: 0 },
  );
  const fetchMock = vi.fn(async () => new Response(stream));
  vi.stubGlobal('fetch', fetchMock);
  return { reading, cancelled, stream, fetchMock };
}

describe('real cancellation reaches provider diagnostic body (synthetic transport)', () => {
  it('propagates actual MCP SDK cancel notification through unchanged approval gate', async () => {
    const body = stalledBody();
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const server = createMemphisMcpServer(manifest, env);
    const client = new Client({ name: 'probe-test', version: '1' });
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    const controller = new AbortController();
    try {
      const result = client.callTool(
        { name: 'memphis_provider_probe', arguments: { provider: 'deepseek' } },
        undefined,
        { signal: controller.signal },
      );
      // Attach rejection handler immediately: SDK drops a cancelled response.
      const settled = result.then(
        () => 'resolved',
        () => 'rejected',
      );
      await Promise.race([
        body.reading,
        settled.then(() => {
          throw new Error('Probe ended before body read');
        }),
      ]);
      controller.abort();
      expect(await settled).toBe('rejected');
      await vi.waitFor(() => expect(body.cancelled).toHaveBeenCalledOnce());
      expect(body.stream.locked).toBe(false);
      expect(body.fetchMock).toHaveBeenCalledOnce();
    } finally {
      controller.abort();
      await client.close();
      await server.close();
    }
  });

  it('propagates existing gateway tool execution abortSignal to the body', async () => {
    const body = stalledBody();
    const controller = new AbortController();
    const tool = createRuntimeHealthTools(env).find(
      (candidate) => candidate.name === 'memphis_provider_probe',
    )!;
    const pending = tool.execute(
      { provider: 'deepseek' },
      { rawEnv: env, abortSignal: controller.signal },
    );
    await body.reading;
    controller.abort();
    await expect(pending).resolves.toMatchObject({ outcome: 'cancelled' });
    expect(body.cancelled).toHaveBeenCalledOnce();
    expect(body.stream.locked).toBe(false);
  });

  it('normal completed POST through actual Fastify injection is not treated as cancelled', async () => {
    // No listener/socket: inject directly using Fastify's local request simulator.
    const app = Fastify();
    registerProviderDiagnosticRoutes(app as never);
    process.env.DEEPSEEK_API_KEY = fixtureKey;
    // The test runner already isolates process.env; use the route's actual env.
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () => new Response(JSON.stringify({ choices: [{ message: { content: 'ok' } }] })),
      ),
    );
    try {
      const response = await app.inject({
        method: 'POST',
        url: '/v1/providers/probe',
        payload: { provider: 'deepseek' },
      });
      expect(response.statusCode).toBe(200);
      expect(response.json()).toMatchObject({ outcome: 'generated' });
    } finally {
      await app.close();
    }
  });
});
