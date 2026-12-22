import { randomUUID } from 'node:crypto';
import { chmodSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';

import Database from 'better-sqlite3';

import { classifyCredentialValue } from './credential-state.js';
import {
  PROVIDER_DIAGNOSTIC_PROVIDERS,
  PROVIDER_PROBE_DEFAULT_TIMEOUT_MS,
  PROVIDER_PROBE_FRESHNESS_TTL_MS,
  PROVIDER_PROBE_MAX_TIMEOUT_MS,
  PROVIDER_PROBE_MIN_TIMEOUT_MS,
  PROVIDER_PROBE_QUOTA_LIMIT,
  PROVIDER_PROBE_QUOTA_WINDOW_MS,
  type CredentialInspectResult,
  type CredentialProbeOutcome,
  type CredentialProbeResult,
  type DiagnosticCredentialSource,
  type DiagnosticCredentialState,
  type DiagnosticOutcome,
  type DiagnosticProvider,
  type DiagnosticVerification,
  type DiagnosticVerificationLevel,
  type DiagnosticVerificationStatus,
  type ProviderProbeResult,
} from './diagnostic-contract.js';
import {
  MinimaxProvider,
  getProviderCredentialReference,
  resolveProviderKeyResult,
  type ProviderKeyResolution,
} from './index.js';
import { DEFAULT_MINIMAX_MODEL } from './minimax/config.js';
import { ProviderHttpError } from './request-error.js';
import { getDataDir } from '../config/paths.js';
import { AppError } from '../core/errors.js';
import { writeSecurityAudit } from '../infra/logging/security-audit.js';
import { withProviderBudget } from '../infra/runtime/provider-budget-ledger.js';
import { listVaultEntryMetadata } from '../security/vault-boundary.js';

export {
  PROVIDER_DIAGNOSTIC_PROVIDERS,
  PROVIDER_PROBE_FRESHNESS_TTL_MS,
  PROVIDER_PROBE_QUOTA_LIMIT,
  PROVIDER_PROBE_QUOTA_WINDOW_MS,
  isProbeEvidenceStale,
  markCachedProbeEvidence,
} from './diagnostic-contract.js';
export type {
  CredentialInspectResult,
  CredentialProbeOutcome,
  CredentialProbeResult,
  DiagnosticCredentialSource,
  DiagnosticCredentialState,
  DiagnosticOutcome,
  DiagnosticProvider,
  DiagnosticVerification,
  DiagnosticVerificationLevel,
  DiagnosticVerificationStatus,
  ProviderProbeResult,
} from './diagnostic-contract.js';

/** Backward-compatible name for the fixed outcome enum. */
export type ProbeOutcome = DiagnosticOutcome;

const PROVIDER_REQUEST_POLICY: Record<
  DiagnosticProvider,
  {
    baseUrlEnv: string;
    defaultBaseUrl: string;
    modelEnv: string;
    defaultModel: string;
  }
> = {
  minimax: {
    baseUrlEnv: 'MINIMAX_BASE_URL',
    defaultBaseUrl: 'https://api.minimax.io/v1',
    modelEnv: 'MINIMAX_MODEL',
    defaultModel: DEFAULT_MINIMAX_MODEL,
  },
  anthropic: {
    baseUrlEnv: 'ANTHROPIC_BASE_URL',
    defaultBaseUrl: 'https://api.anthropic.com',
    modelEnv: 'ANTHROPIC_MODEL',
    defaultModel: 'claude-opus-4-6',
  },
  deepseek: {
    baseUrlEnv: 'DEEPSEEK_API_BASE',
    defaultBaseUrl: 'https://api.deepseek.com',
    modelEnv: 'DEEPSEEK_MODEL',
    defaultModel: 'deepseek-flash',
  },
  glm: {
    baseUrlEnv: 'GLM_BASE_URL',
    defaultBaseUrl: 'https://open.bigmodel.cn/api/paas/v4',
    modelEnv: 'GLM_MODEL',
    defaultModel: 'glm-4-flash',
  },
};

const PROBE_PROMPT = 'Reply with exactly MEMPHIS_OK.';
const PROBE_MAX_RESPONSE_CHARS = 65_536;

class ProbeInvalidResponseError extends Error {
  constructor() {
    super('invalid probe response');
    this.name = 'ProbeInvalidResponseError';
  }
}

function isDiagnosticProvider(provider: string): provider is DiagnosticProvider {
  return (PROVIDER_DIAGNOSTIC_PROVIDERS as readonly string[]).includes(provider);
}

function buildVerification(
  level: DiagnosticVerificationLevel,
  status: DiagnosticVerificationStatus,
  startedAt: number,
  nowMs: number,
): DiagnosticVerification {
  const checkedAt = new Date(nowMs).toISOString();
  return {
    level,
    status,
    checkedAt,
    durationMs: Math.max(0, Math.round(performance.now() - startedAt)),
    cached: false,
    stale: false,
    freshUntil: new Date(nowMs + PROVIDER_PROBE_FRESHNESS_TTL_MS).toISOString(),
  };
}

/**
 * Validate a configured provider destination. Destination is resolved from
 * the provider's fixed base-URL env/default only; the caller can never pass an
 * arbitrary URL. HTTPS only, no userinfo, query or fragment.
 */
function validatedBaseUrl(provider: DiagnosticProvider, rawEnv: NodeJS.ProcessEnv): string | null {
  const policy = PROVIDER_REQUEST_POLICY[provider];
  const configured = (rawEnv[policy.baseUrlEnv]?.trim() || policy.defaultBaseUrl).replace(
    /\/+$/,
    '',
  );
  let parsed: URL;
  try {
    parsed = new URL(configured);
  } catch {
    return null;
  }
  if (
    parsed.protocol !== 'https:' ||
    parsed.username ||
    parsed.password ||
    parsed.search ||
    parsed.hash
  ) {
    return null;
  }
  return parsed.href.replace(/\/+$/, '');
}

function modelFor(provider: DiagnosticProvider, rawEnv: NodeJS.ProcessEnv): string {
  const policy = PROVIDER_REQUEST_POLICY[provider];
  return rawEnv[policy.modelEnv]?.trim() || policy.defaultModel;
}

function mapProviderStatus(status: number): DiagnosticOutcome {
  switch (status) {
    case 400:
    case 422:
      return 'bad-request';
    case 401:
      return 'unauthorized';
    case 403:
      return 'forbidden';
    case 404:
      return 'model-or-endpoint-not-found';
    case 408:
      return 'timeout';
    case 429:
      return 'rate-limited';
    default:
      return 'provider-error';
  }
}

function errorChainMentions(error: unknown, pattern: RegExp): boolean {
  let current: unknown = error;
  for (let depth = 0; depth < 4 && current; depth += 1) {
    if (current instanceof Error && pattern.test(current.message)) return true;
    if (typeof current === 'string' && pattern.test(current)) return true;
    if (typeof current !== 'object' || current === null) break;
    current = (current as { cause?: unknown }).cause;
  }
  return false;
}

function resolveProbeTimeoutMs(
  options: { timeoutMs?: number },
  rawEnv: NodeJS.ProcessEnv,
): number {
  const fromEnv = Number.parseInt(rawEnv.MEMPHIS_PROVIDER_PROBE_TIMEOUT_MS ?? '', 10);
  const requested =
    options.timeoutMs ??
    (Number.isFinite(fromEnv) && fromEnv > 0 ? fromEnv : PROVIDER_PROBE_DEFAULT_TIMEOUT_MS);
  return Math.min(
    PROVIDER_PROBE_MAX_TIMEOUT_MS,
    Math.max(PROVIDER_PROBE_MIN_TIMEOUT_MS, Math.trunc(requested)),
  );
}

/**
 * Persisted scoped quota for remote probes.
 *
 * Protects the operator's paid provider budget and upstream rate limits: at
 * most 10 remote generation probes per provider per 15 minutes across process
 * restarts. It is cost/abuse control, not an exfiltration defense; the
 * credential boundary and fixed DTOs own that guarantee.
 */
function reserveProbe(rawEnv: NodeJS.ProcessEnv, provider: string): boolean {
  const directory = join(getDataDir(rawEnv), 'state');
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const path = join(directory, 'provider-probe-quota.sqlite');
  const db = new Database(path);
  try {
    chmodSync(path, 0o600);
    db.pragma('busy_timeout = 3000');
    db.exec('CREATE TABLE IF NOT EXISTS attempts (provider TEXT NOT NULL, at INTEGER NOT NULL)');
    return db
      .transaction(() => {
        const now = Date.now();
        db.prepare('DELETE FROM attempts WHERE at <= ?').run(
          now - PROVIDER_PROBE_QUOTA_WINDOW_MS,
        );
        const row = db
          .prepare('SELECT count(*) AS count FROM attempts WHERE provider = ?')
          .get(provider) as { count: number };
        if (row.count >= PROVIDER_PROBE_QUOTA_LIMIT) return false;
        db.prepare('INSERT INTO attempts VALUES (?, ?)').run(provider, now);
        return true;
      })
      .immediate();
  } finally {
    db.close();
  }
}

function responseHasText(provider: DiagnosticProvider, parsed: unknown): boolean {
  if (!parsed || typeof parsed !== 'object') return false;
  if (provider === 'anthropic') {
    const content = (parsed as { content?: unknown }).content;
    if (!Array.isArray(content)) return false;
    return content.some(
      (block) =>
        Boolean(block) &&
        typeof block === 'object' &&
        (block as { type?: unknown }).type === 'text' &&
        typeof (block as { text?: unknown }).text === 'string' &&
        (block as { text: string }).text.trim().length > 0,
    );
  }
  const choices = (parsed as { choices?: unknown }).choices;
  if (!Array.isArray(choices) || choices.length === 0) return false;
  const first = choices[0] as { message?: { content?: unknown } } | undefined;
  return (
    typeof first?.message?.content === 'string' && first.message.content.trim().length > 0
  );
}

async function executeConfiguredProbe(
  provider: DiagnosticProvider,
  baseUrl: string,
  apiKey: string,
  rawEnv: NodeJS.ProcessEnv,
  signal: AbortSignal,
): Promise<void> {
  const model = modelFor(provider, rawEnv);
  if (provider === 'minimax') {
    const client = new MinimaxProvider({
      apiKey,
      model,
      baseUrl,
      rawEnv,
    });
    const messages = [{ role: 'user' as const, content: PROBE_PROMPT }];
    try {
      const reply = await withProviderBudget({
        provider,
        model: rawEnv.MINIMAX_MODEL ?? client.defaultModel(),
        env: rawEnv,
        input: { messages },
        outputTokens: 32,
        invoke: (maxTokens) =>
          client.chat(messages, {
            maxTokens,
            temperature: 0,
            signal,
            rejectRedirects: true,
          }),
        usage: (result) =>
          result.tokens
            ? { total: result.tokens.total, estimated: result.tokens.estimated }
            : undefined,
      });
      if (!reply.content || !reply.content.trim()) throw new ProbeInvalidResponseError();
      return;
    } catch (error) {
      if (error instanceof AppError && error.details?.source === 'provider-budget') {
        throw error;
      }
      if (error instanceof ProbeInvalidResponseError) throw error;
      if (error instanceof ProviderHttpError) throw error;
      if (error instanceof SyntaxError) throw new ProbeInvalidResponseError();
      throw error;
    }
  }

  let endpoint: string;
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  let body: Record<string, unknown>;
  if (provider === 'anthropic') {
    endpoint = `${baseUrl}/v1/messages`;
    headers['x-api-key'] = apiKey;
    headers['anthropic-version'] = '2023-06-01';
    body = {
      model,
      max_tokens: 32,
      temperature: 0,
      messages: [{ role: 'user', content: PROBE_PROMPT }],
    };
  } else {
    endpoint = `${baseUrl}/chat/completions`;
    headers.Authorization = `Bearer ${apiKey}`;
    body = {
      model,
      messages: [{ role: 'user', content: PROBE_PROMPT }],
      max_tokens: 32,
      temperature: 0,
    };
  }

  const response = await fetch(endpoint, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
    signal,
    redirect: 'error',
  });
  if (!response.ok) {
    void response.body?.cancel();
    throw new ProviderHttpError(response.status);
  }
  const advertisedLength = Number(response.headers.get('content-length') ?? '');
  if (Number.isFinite(advertisedLength) && advertisedLength > PROBE_MAX_RESPONSE_CHARS) {
    void response.body?.cancel();
    throw new ProbeInvalidResponseError();
  }
  const text = await response.text();
  if (text.length > PROBE_MAX_RESPONSE_CHARS) throw new ProbeInvalidResponseError();
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new ProbeInvalidResponseError();
  }
  if (!responseHasText(provider, parsed)) throw new ProbeInvalidResponseError();
}

function inspectAudit(
  result: CredentialInspectResult,
  rawEnv: NodeJS.ProcessEnv,
): void {
  writeSecurityAudit(
    {
      action: 'credential.inspect',
      status: result.outcome === 'configured' ? 'allowed' : 'blocked',
      details: {
        requestId: result.requestId,
        provider: result.provider,
        level: result.verification.level,
        status: result.verification.status,
        outcome: result.outcome,
        credentialState: result.credentialState,
        credentialSource: result.credentialSource,
        durationMs: result.verification.durationMs,
      },
    },
    rawEnv,
  );
}

function probeAudit(result: CredentialProbeResult, rawEnv: NodeJS.ProcessEnv): void {
  writeSecurityAudit(
    {
      action: 'credential.probe',
      status: result.outcome === 'usable' ? 'allowed' : 'blocked',
      details: {
        requestId: result.requestId,
        provider: result.provider,
        level: result.verification.level,
        status: result.verification.status,
        outcome: result.outcome,
        credentialState: result.credentialState,
        credentialSource: result.credentialSource,
        durationMs: result.verification.durationMs,
      },
    },
    rawEnv,
  );
}

function providerProbeAudit(
  result: ProviderProbeResult,
  rawEnv: NodeJS.ProcessEnv,
  networkStarted: boolean,
): void {
  const details = {
    requestId: result.requestId,
    provider: result.provider,
    level: result.verification.level,
    status: result.verification.status,
    outcome: result.outcome,
    credentialState: result.credentialState,
    credentialSource: result.credentialSource,
    durationMs: result.verification.durationMs,
  };
  if (!networkStarted) {
    writeSecurityAudit({ action: 'provider.probe.denied', status: 'blocked', details }, rawEnv);
    return;
  }
  if (result.outcome === 'cancelled') {
    writeSecurityAudit({ action: 'provider.probe.cancelled', status: 'blocked', details }, rawEnv);
    return;
  }
  writeSecurityAudit(
    {
      action: 'provider.probe.finished',
      status: result.outcome === 'generated' ? 'allowed' : 'blocked',
      details,
    },
    rawEnv,
  );
}

/**
 * `credential.inspect`: configuration readiness and vault metadata presence
 * without decrypting the credential and without any provider request.
 */
export function inspectCredential(
  provider: string,
  rawEnv: NodeJS.ProcessEnv = process.env,
): CredentialInspectResult {
  const startedAt = performance.now();
  const requestId = randomUUID();
  const nowMs = Date.now();

  const finish = (
    outcome: DiagnosticOutcome,
    credentialSource: DiagnosticCredentialSource,
    credentialState: DiagnosticCredentialState,
    status: DiagnosticVerificationStatus,
  ): CredentialInspectResult => {
    const result: CredentialInspectResult = {
      schemaVersion: 1,
      operation: 'credential.inspect',
      requestId,
      provider,
      credentialSource,
      credentialState,
      outcome,
      verification: buildVerification('configuration', status, startedAt, nowMs),
    };
    inspectAudit(result, rawEnv);
    return result;
  };

  if (!isDiagnosticProvider(provider)) {
    return finish('unsupported', 'none', 'unavailable', 'not-run');
  }
  const ref = getProviderCredentialReference(provider, rawEnv);
  if (!ref) return finish('unsupported', 'none', 'unavailable', 'not-run');

  if (ref.vaultKey) {
    try {
      const metadata = listVaultEntryMetadata(
        { surface: 'system', command: 'credential.inspect' },
        rawEnv,
        ref.vaultKey,
        { latestPerKey: true },
      );
      if (metadata.length > 0) {
        if (!metadata[0]!.integrityOk) {
          return finish('credential-error', 'vault', 'unavailable', 'failed');
        }
        return finish('configured', 'vault', 'present', 'passed');
      }
    } catch {
      return finish('credential-error', 'vault', 'unavailable', 'failed');
    }
    if (rawEnv[ref.plaintextEnv]?.trim()) {
      return finish('conflict', 'conflict', 'conflict', 'failed');
    }
    return finish('not-configured', 'none', 'missing', 'failed');
  }

  const classification = classifyCredentialValue(rawEnv[ref.plaintextEnv]);
  if (classification === 'missing') {
    return finish('not-configured', 'none', 'missing', 'failed');
  }
  if (classification === 'placeholder') {
    return finish('placeholder', 'plaintext', 'placeholder', 'failed');
  }
  return finish('configured', 'plaintext', 'present', 'passed');
}

/**
 * `credential.probe`: local authentication/decryption of the configured
 * credential. Performs no network request and never claims remote success.
 */
export async function probeCredential(
  provider: string,
  options: { signal?: AbortSignal } = {},
  rawEnv: NodeJS.ProcessEnv = process.env,
): Promise<CredentialProbeResult> {
  const startedAt = performance.now();
  const requestId = randomUUID();
  const nowMs = Date.now();

  const finish = (
    outcome: CredentialProbeOutcome,
    credentialSource: DiagnosticCredentialSource,
    credentialState: DiagnosticCredentialState,
    level: DiagnosticVerificationLevel,
    status: DiagnosticVerificationStatus,
  ): CredentialProbeResult => {
    const result: CredentialProbeResult = {
      schemaVersion: 1,
      operation: 'credential.probe',
      requestId,
      provider,
      credentialSource,
      credentialState,
      outcome,
      verification: buildVerification(level, status, startedAt, nowMs),
    };
    probeAudit(result, rawEnv);
    return result;
  };

  if (!isDiagnosticProvider(provider)) {
    return finish('unsupported', 'none', 'unavailable', 'configuration', 'not-run');
  }
  const ref = getProviderCredentialReference(provider, rawEnv);
  if (!ref) return finish('unsupported', 'none', 'unavailable', 'configuration', 'not-run');
  const preferredLevel: DiagnosticVerificationLevel = ref.vaultKey
    ? 'local-decryption'
    : 'configuration';
  if (options.signal?.aborted) {
    return finish('cancelled', 'unknown', 'unknown', preferredLevel, 'not-run');
  }

  const resolution: ProviderKeyResolution = resolveProviderKeyResult(provider, rawEnv);
  if (resolution.source === 'vault' || resolution.source === 'plaintext') {
    const classification = classifyCredentialValue(resolution.key);
    const level: DiagnosticVerificationLevel =
      resolution.source === 'vault' ? 'local-decryption' : 'configuration';
    if (classification === 'placeholder') {
      return finish('placeholder', resolution.source, 'placeholder', level, 'failed');
    }
    if (classification === 'present') {
      return finish(
        'usable',
        resolution.source,
        resolution.source === 'vault' ? 'decryptable' : 'present',
        level,
        'passed',
      );
    }
    return finish('credential-error', resolution.source, 'unavailable', level, 'failed');
  }
  if (resolution.source === 'conflict') {
    return finish('conflict', 'conflict', 'conflict', 'configuration', 'failed');
  }
  if (resolution.reason === 'vault_error') {
    return finish(
      'credential-error',
      ref.vaultKey ? 'vault' : 'none',
      'decrypt-failed',
      ref.vaultKey ? 'local-decryption' : 'configuration',
      'failed',
    );
  }
  if (resolution.reason === 'vault_not_found') {
    return finish('not-configured', 'none', 'missing', 'local-decryption', 'failed');
  }
  return finish('not-configured', 'none', 'missing', 'configuration', 'failed');
}

/**
 * `provider.probe`: bounded remote generation probe against the configured
 * destination for a supported provider. Fixed destination policy, redirect
 * rejection, cancellation, short deadline and persisted quota.
 */
export async function probeProvider(
  provider: string,
  options: { signal?: AbortSignal; timeoutMs?: number } = {},
  rawEnv: NodeJS.ProcessEnv = process.env,
): Promise<ProviderProbeResult> {
  const startedAt = performance.now();
  const requestId = randomUUID();
  const nowMs = Date.now();
  let networkStarted = false;

  const finish = (
    outcome: DiagnosticOutcome,
    credentialSource: DiagnosticCredentialSource,
    credentialState: DiagnosticCredentialState,
    level: DiagnosticVerificationLevel,
    status: DiagnosticVerificationStatus,
  ): ProviderProbeResult => {
    const result: ProviderProbeResult = {
      schemaVersion: 1,
      operation: 'provider.probe',
      requestId,
      provider,
      credentialSource,
      credentialState,
      outcome,
      verification: buildVerification(level, status, startedAt, nowMs),
    };
    providerProbeAudit(result, rawEnv, networkStarted);
    return result;
  };

  if (!isDiagnosticProvider(provider)) {
    return finish('unsupported', 'none', 'unavailable', 'configuration', 'not-run');
  }
  const ref = getProviderCredentialReference(provider, rawEnv);
  if (!ref) return finish('unsupported', 'none', 'unavailable', 'configuration', 'not-run');
  if (options.signal?.aborted) {
    return finish('cancelled', 'unknown', 'unknown', 'generation', 'not-run');
  }

  const resolution = resolveProviderKeyResult(provider, rawEnv);
  let credentialSource: DiagnosticCredentialSource;
  let credentialState: DiagnosticCredentialState;
  let apiKey: string;
  if (resolution.source === 'vault' || resolution.source === 'plaintext') {
    const classification = classifyCredentialValue(resolution.key);
    const localLevel: DiagnosticVerificationLevel =
      resolution.source === 'vault' ? 'local-decryption' : 'configuration';
    if (classification === 'placeholder') {
      return finish('placeholder', resolution.source, 'placeholder', localLevel, 'failed');
    }
    if (classification !== 'present') {
      return finish('credential-error', resolution.source, 'unavailable', localLevel, 'failed');
    }
    credentialSource = resolution.source;
    credentialState = resolution.source === 'vault' ? 'decryptable' : 'present';
    apiKey = resolution.key;
  } else if (resolution.source === 'conflict') {
    return finish('conflict', 'conflict', 'conflict', 'configuration', 'failed');
  } else if (resolution.reason === 'vault_error') {
    return finish(
      'credential-error',
      ref.vaultKey ? 'vault' : 'none',
      'decrypt-failed',
      ref.vaultKey ? 'local-decryption' : 'configuration',
      'failed',
    );
  } else {
    return finish('not-configured', 'none', 'missing', 'configuration', 'failed');
  }

  const baseUrl = validatedBaseUrl(provider, rawEnv);
  if (!baseUrl) {
    return finish('destination-denied', credentialSource, credentialState, 'generation', 'not-run');
  }
  try {
    if (!reserveProbe(rawEnv, provider)) {
      return finish('rate-limited', credentialSource, credentialState, 'generation', 'not-run');
    }
  } catch {
    return finish('provider-error', credentialSource, credentialState, 'generation', 'failed');
  }

  const timeoutMs = resolveProbeTimeoutMs(options, rawEnv);
  const deadline = AbortSignal.timeout(timeoutMs);
  const signal = options.signal ? AbortSignal.any([options.signal, deadline]) : deadline;
  writeSecurityAudit(
    {
      action: 'provider.probe.allowed',
      status: 'allowed',
      details: { requestId, provider, level: 'generation', credentialState },
    },
    rawEnv,
  );
  writeSecurityAudit(
    {
      action: 'provider.probe.started',
      status: 'allowed',
      details: { requestId, provider, level: 'generation' },
    },
    rawEnv,
  );
  networkStarted = true;

  try {
    await executeConfiguredProbe(provider, baseUrl, apiKey, rawEnv, signal);
    return finish('generated', credentialSource, credentialState, 'generation', 'passed');
  } catch (error) {
    if (options.signal?.aborted) {
      return finish('cancelled', credentialSource, credentialState, 'generation', 'not-run');
    }
    if (deadline.aborted) {
      return finish('timeout', credentialSource, credentialState, 'generation', 'failed');
    }
    if (error instanceof AppError && error.details?.source === 'provider-budget') {
      return finish('rate-limited', credentialSource, credentialState, 'generation', 'failed');
    }
    if (error instanceof ProviderHttpError) {
      return finish(
        mapProviderStatus(error.status),
        credentialSource,
        credentialState,
        'generation',
        'failed',
      );
    }
    if (error instanceof ProbeInvalidResponseError || error instanceof SyntaxError) {
      return finish('invalid-response', credentialSource, credentialState, 'generation', 'failed');
    }
    if (errorChainMentions(error, /redirect/i)) {
      return finish('destination-denied', credentialSource, credentialState, 'generation', 'failed');
    }
    if (errorChainMentions(error, /abort|timeout|timed out/i)) {
      return finish('timeout', credentialSource, credentialState, 'generation', 'failed');
    }
    return finish('network-error', credentialSource, credentialState, 'generation', 'failed');
  }
}
