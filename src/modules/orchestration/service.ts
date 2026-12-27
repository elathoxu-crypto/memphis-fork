import { ProviderPolicy } from './provider-policy.js';
import { MEMPHIS_SAFE_MODE } from '../../config/env-registry.js';
import type { LLMProvider } from '../../core/contracts/llm-provider.js';
import { AppError } from '../../core/errors.js';
import {
  PROVIDER_NAMES,
  type GenerateInput,
  type GenerateResult,
  type ProviderName,
  type ProviderTraceAttempt,
  type ProviderCascadeResult,
} from '../../core/types.js';
import {
  assertOfflineRequestFits,
  buildOfflineFallbackPrompt,
  isFreshUserExchange,
  localFallbackEnabled,
  offlineFallbackNotice,
  offlineOutputTokens,
  type OfflineFallbackCandidate,
} from '../../gateway/offline-local-fallback.js';
import { metrics } from '../../infra/logging/metrics.js';
import { withProviderBudget } from '../../infra/runtime/provider-budget-ledger.js';
import {
  sanitizeDegradationReason,
  validateProviderName,
} from '../../infra/security/sanitizers.js';
import { classifyProviderCredential } from '../../providers/credential-state.js';
import {
  projectProviderHealth,
  providerHealthErrorFailure,
  providerHealthFailure,
} from '../../providers/health-projection.js';
import { resolveProviderKey } from '../../providers/index.js';
import type { ChatOptions } from '../../providers/index.js';
import { codexLocalFallbackReason } from '../../providers/openai-codex/client.js';
import { projectPublicOperationError } from '../../providers/public-error-projection.js';
import { normalizeRuntimeProvider, type RuntimeProvider } from '../../providers/runtime.js';

/**
 * Operator-preferred default cascade order. Ollama primary (sovereign-AI:
 * local model first, no key required, runs on the operator's box), Anthropic
 * second (online flagship for harder turns), Minimax third (cheap volume),
 * local-fallback always-succeeds safety net.
 * Override with MEMPHIS_PROVIDER_CASCADE=comma,separated,list.
 */
export const DEFAULT_PROVIDER_CASCADE: ProviderName[] = [
  'ollama',
  'anthropic',
  'minimax',
  'local-fallback',
];

/**
 * Parse MEMPHIS_PROVIDER_CASCADE env value into a validated list. Every entry
 * must match a known PROVIDER_NAMES value — we fail loud on typos rather than
 * silently skipping, because a wrong cascade means the operator thought they
 * had a fallback they don't actually have.
 */
export function parseCascadeOrder(rawValue: string | undefined): ProviderName[] {
  if (!rawValue || !rawValue.trim()) return [...DEFAULT_PROVIDER_CASCADE];
  const parts = rawValue
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean);
  if (parts.length === 0) return [...DEFAULT_PROVIDER_CASCADE];

  const seen = new Set<ProviderName>();
  const result: ProviderName[] = [];
  for (const part of parts) {
    if (!(PROVIDER_NAMES as readonly string[]).includes(part)) {
      throw new AppError(
        'VALIDATION_ERROR',
        `MEMPHIS_PROVIDER_CASCADE contains unknown provider '${part}'. ` +
          `Valid names: ${PROVIDER_NAMES.join(', ')}`,
        400,
      );
    }
    const name = part as ProviderName;
    if (!seen.has(name)) {
      seen.add(name);
      result.push(name);
    }
  }
  // Always guarantee local-fallback terminates the cascade. Without it, a
  // fully-degraded state throws — that's worse than falling through to safe
  // canned output.
  if (!seen.has('local-fallback')) result.push('local-fallback');
  return result;
}

export type OrchestratorDeps = {
  defaultProvider: ProviderName;
  providers: Array<RuntimeProvider | LLMProvider>;
  fallbackProvider?: ProviderName;
  maxRetries?: number;
  providerCooldownMs?: number;
  /** Ordered cascade of providers to try after the requested one. Defaults to DEFAULT_PROVIDER_CASCADE. */
  cascadeOrder?: ProviderName[];
};

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isRetryable(error: unknown): boolean {
  if (!(error instanceof AppError)) return false;
  return (
    error.code === 'PROVIDER_TIMEOUT' ||
    error.code === 'PROVIDER_UNAVAILABLE' ||
    error.code === 'PROVIDER_RATE_LIMIT'
  );
}

/**
 * Detect timeout / stream-disconnect errors that warrant automatic
 * failover to the next provider in the cascade.
 *
 * Operator hit this 2026-05-11: MiniMax stream timing out on long-context
 * turns (88k tokens, 45s timeout), forcing manual provider switch in
 * .env + restart. The architectural fix is to retry the SAME turn on the
 * next-in-cascade provider rather than crash the turn or leave the
 * operator to dispatch by hand.
 *
 * Whitelist (vs blanket retry-on-anything): timeouts + stream-disconnects
 * are network-shape problems where another provider plausibly succeeds.
 * Auth failures, 400-bad-request, validation errors are NOT — they would
 * keep failing the same way on the next provider, just slower.
 */
function isTimeoutLikeError(error: unknown): boolean {
  // AppError with explicit PROVIDER_TIMEOUT or PROVIDER_UNAVAILABLE classification.
  if (error instanceof AppError) {
    if (error.code === 'PROVIDER_TIMEOUT' || error.code === 'PROVIDER_UNAVAILABLE') {
      return true;
    }
  }
  // Fall through to message-shape detection for fetch / undici / node:net
  // errors that haven't been wrapped in AppError yet (Anthropic, MiniMax,
  // and Ollama adapters all surface raw fetch errors today).
  if (error instanceof Error) {
    const msg = error.message.toLowerCase();
    if (
      msg.includes('timed out') ||
      msg.includes('timeout') ||
      msg.includes('econnreset') ||
      msg.includes('socket hang up') ||
      msg.includes('reading response') ||
      msg.includes('aborted') ||
      msg.includes('stream disconnect') ||
      msg.includes('the operation was aborted')
    ) {
      return true;
    }
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ECONNRESET' || code === 'ETIMEDOUT' || code === 'UND_ERR_HEADERS_TIMEOUT') {
      return true;
    }
    if (error.name === 'AbortError' || error.name === 'TimeoutError') {
      return true;
    }
  }
  return false;
}

function isFailoverEnabled(rawEnv: NodeJS.ProcessEnv = process.env): boolean {
  const flag = (rawEnv.MEMPHIS_PROVIDER_AUTO_FAILOVER ?? '1').trim();
  return flag !== '0' && flag.toLowerCase() !== 'false';
}

function appendFailoverStamp(
  output: string,
  to: { name: ProviderName; model?: string },
  from: { name: ProviderName; reason: string },
): string {
  // Mirror the existing provider-stamp pattern from turn-runtime.ts:115-134
  // — visible footer + reason. Operator sees "via X (failover from Y/timeout)"
  // in chat output so they know an automatic recovery happened.
  const modelSuffix = to.model ? `/${to.model}` : '';
  return `${output}\n\n— via ${to.name}${modelSuffix} (failover from ${from.name}/${from.reason})`;
}

export interface DefaultProviderSwapResult {
  changed: boolean;
  previous: ProviderName;
  next: ProviderName;
}

/**
 * Providers whose `isConfigured()` is driven by an API key. Everything
 * else (local-fallback, ollama) is keyed on reachability, not on a
 * credential, and reporting a credential state for them would be
 * meaningless.
 *
 * Mirrors the `VAULT_KEY_MAP` / `PLAINTEXT_KEY_MAP` tables in
 * `src/providers/index.ts`; kept local rather than exported from there
 * so this module does not grow a dependency on the provider registry's
 * internals.
 */
const PROVIDERS_REQUIRING_CREDENTIAL: ReadonlySet<string> = new Set([
  'minimax',
  'anthropic',
  'deepseek',
  'glm',
  'shared-llm',
  'decentralized-llm',
]);

export class OrchestrationService {
  private readonly providers = new Map<ProviderName, RuntimeProvider>();
  private readonly maxRetries: number;
  private readonly providerPolicy: ProviderPolicy;
  private readonly cascadeOrder: ProviderName[];
  private currentDefaultProvider: ProviderName;

  constructor(private readonly deps: OrchestratorDeps) {
    for (const provider of deps.providers) {
      const normalized = normalizeRuntimeProvider(provider);
      this.providers.set(normalized.name, normalized);
    }
    this.maxRetries = deps.maxRetries ?? 2;
    this.providerPolicy = new ProviderPolicy(deps.providerCooldownMs ?? 30_000);
    this.cascadeOrder =
      deps.cascadeOrder && deps.cascadeOrder.length > 0
        ? [...deps.cascadeOrder]
        : [...DEFAULT_PROVIDER_CASCADE];
    this.currentDefaultProvider = deps.defaultProvider;
  }

  /** Read-only view of the configured cascade order (for /status + tests). */
  public getCascadeOrder(): ProviderName[] {
    return [...this.cascadeOrder];
  }

  /** Local-only fallback deliberately requires the configured cascade to opt
   * into Ollama. A configured paid provider and the echo fallback are not
   * equivalent to a working on-device model. No network probe is sent here. */
  public getOfflineFallbackProvider(
    primary: string,
    rawEnv: NodeJS.ProcessEnv = process.env,
  ): OfflineFallbackCandidate | undefined {
    if (primary !== 'openai' || !localFallbackEnabled(rawEnv)) return undefined;
    const position = this.cascadeOrder.indexOf('ollama');
    const provider = this.providers.get('ollama');
    if (
      position < 0 ||
      !provider ||
      !provider.isConfigured() ||
      provider.isLocalEndpoint?.() !== true ||
      this.providerPolicy.isInCooldown('ollama')
    )
      return undefined;
    return { provider, tier: position + 2 };
  }

  /** Current default provider — reflects any runtime hot-swaps. */
  public getDefaultProvider(): ProviderName {
    return this.currentDefaultProvider;
  }

  /**
   * Hot-swap the default provider at runtime. Validates the name against the
   * registered provider list (typo on a `/config set DEFAULT_PROVIDER=...`
   * shouldn't silently land on local-fallback). Caller is responsible for the
   * audit log entry; this method just mutates the live cache.
   *
   * Returns `{ changed }` so the caller can skip the audit + reply when the
   * value already matches.
   */
  public setDefaultProvider(name: string): DefaultProviderSwapResult {
    if (!(PROVIDER_NAMES as readonly string[]).includes(name)) {
      throw new AppError(
        'VALIDATION_ERROR',
        `setDefaultProvider: unknown provider '${name}'. Valid: ${PROVIDER_NAMES.join(', ')}`,
        400,
      );
    }
    const next = name as ProviderName;
    if (!this.providers.has(next)) {
      throw new AppError(
        'PROVIDER_UNAVAILABLE',
        `setDefaultProvider: '${next}' is a known provider name but is not registered in this runtime. Configure its credentials before swapping.`,
        400,
      );
    }
    const previous = this.currentDefaultProvider;
    if (previous === next) {
      return { changed: false, previous, next };
    }
    this.currentDefaultProvider = next;
    return { changed: true, previous, next };
  }

  private pickAutoProvider(strategy: 'default' | 'latency-aware'): ProviderName {
    if (strategy === 'default') return this.currentDefaultProvider;

    const available = [...this.providers.keys()].filter(
      (name) => !this.providerPolicy.isInCooldown(name),
    );
    if (available.length === 0) return this.currentDefaultProvider;

    const stats = metrics.snapshot().providers;
    const ordered = [...available].sort((a, b) => {
      const sa = stats.find((s) => s.provider === a);
      const sb = stats.find((s) => s.provider === b);
      const la = sa?.avgLatencyMs ?? Number.MAX_SAFE_INTEGER;
      const lb = sb?.avgLatencyMs ?? Number.MAX_SAFE_INTEGER;
      return la - lb;
    });

    return ordered[0] ?? this.currentDefaultProvider;
  }

  public resolveProvider(
    requested?: 'auto' | ProviderName,
    strategy: 'default' | 'latency-aware' = 'default',
  ): RuntimeProvider {
    const providerName =
      requested && requested !== 'auto' ? requested : this.pickAutoProvider(strategy);
    const provider = this.providers.get(providerName);

    if (!provider) {
      throw new AppError('PROVIDER_UNAVAILABLE', `Provider not configured: ${providerName}`, 503);
    }

    if (this.providerPolicy.isInCooldown(providerName)) {
      throw new AppError('PROVIDER_UNAVAILABLE', `Provider in cooldown: ${providerName}`, 503, {
        remainingCooldownMs: this.providerPolicy.remainingCooldownMs(providerName),
      });
    }

    return provider;
  }

  public resolveRuntimeProvider(
    requested?: 'auto' | ProviderName,
    strategy: 'default' | 'latency-aware' = 'default',
  ): RuntimeProvider {
    // Use cascade internally - existing callers get resilience automatically
    const cascade = this.resolveProviderCascade(requested, strategy);
    return cascade.provider;
  }

  /**
   * Resolve provider via cascade walk: [requested, defaultProvider, ...cascadeOrder]
   * deduped. Tier is the 1-indexed position in the walk. Tier 1 is the first
   * slot (the requested provider if explicit, or the default otherwise). Later
   * tiers are whichever position in the cascade actually served the request.
   *
   * Operator default cascade: ollama → anthropic → minimax → local-fallback
   * (see DEFAULT_PROVIDER_CASCADE). Override with MEMPHIS_PROVIDER_CASCADE.
   *
   * NEVER throws when local-fallback is registered (which parseCascadeOrder
   * guarantees). Sanitizes all degradation reasons before returning.
   */
  private resolveProviderCascade(
    requested?: 'auto' | ProviderName,
    strategy: 'default' | 'latency-aware' = 'default',
  ): ProviderCascadeResult {
    let resolvedRequested: ProviderName =
      requested && requested !== 'auto' ? requested : this.pickAutoProvider(strategy);

    // SECURITY: reject path-traversal/injection attempts in provider names.
    if (!validateProviderName(resolvedRequested)) {
      resolvedRequested = 'local-fallback';
    }

    // Build the walk list: requested first (tier 1), then default provider
    // as a safety net (preserves behaviour for operators whose default isn't
    // in cascadeOrder), then the full cascade. Dedupe preserves first-seen
    // position so tier numbers are stable.
    const walk: ProviderName[] = [];
    const seen = new Set<ProviderName>();
    const push = (name: ProviderName): void => {
      if (!seen.has(name)) {
        seen.add(name);
        walk.push(name);
      }
    };
    push(resolvedRequested);
    if (resolvedRequested !== 'openai') {
      push(this.currentDefaultProvider);
      for (const name of this.cascadeOrder) push(name);
    }
    // local-fallback is the always-succeeds terminator; make sure it's in the
    // walk even if the operator omitted it from cascadeOrder and default.
    if (resolvedRequested !== 'openai') push('local-fallback');

    const skipReasons: string[] = [];
    for (let i = 0; i < walk.length; i += 1) {
      const name = walk[i];
      const provider = this.providers.get(name);
      if (!provider) {
        skipReasons.push(`${name} unavailable`);
        continue;
      }
      if (this.providerPolicy.isInCooldown(name)) {
        skipReasons.push(
          `${name} in cooldown (${this.providerPolicy.remainingCooldownMs(name)}ms remaining)`,
        );
        continue;
      }
      const tier = i + 1;
      const degraded = tier > 1;
      return {
        provider,
        degraded,
        tier,
        originalRequested: resolvedRequested,
        actualProvider: name,
        reason: degraded
          ? sanitizeDegradationReason(
              skipReasons.length > 0
                ? skipReasons.join('; ')
                : `all providers unavailable, using ${name}`,
            )
          : undefined,
      };
    }

    if (resolvedRequested === 'openai') {
      throw new AppError(
        'PROVIDER_UNAVAILABLE',
        'OpenAI provider unavailable; automatic local fallback requires a verified pre-result failure.',
        503,
      );
    }

    // Only reachable if local-fallback isn't registered at all — treat as a
    // runtime-misconfig rather than silently returning something invalid.
    throw new AppError(
      'PROVIDER_UNAVAILABLE',
      'Critical: cascade exhausted — local-fallback not registered',
      503,
    );
  }

  /**
   * Public API for getting cascade result with degradation info
   */
  public getCascadeResult(
    requested?: 'auto' | ProviderName,
    strategy: 'default' | 'latency-aware' = 'default',
  ): ProviderCascadeResult {
    return this.resolveProviderCascade(requested, strategy);
  }

  public async chat(
    input: GenerateInput & { provider?: 'auto' | ProviderName },
  ): Promise<GenerateResult> {
    if (MEMPHIS_SAFE_MODE.read(process.env).toLowerCase() === 'true') {
      throw new AppError(
        'PERMISSION_DENIED',
        'forbidden in safe mode: generation is disabled',
        403,
      );
    }

    if (!input.messages || input.messages.length === 0) {
      throw new AppError('VALIDATION_ERROR', 'messages[] is required for chat()', 400);
    }

    const opts: ChatOptions = {
      model: input.model,
      temperature: input.options?.temperature,
      maxTokens: input.options?.maxTokens,
      systemPrompt: input.systemPrompt,
      tools: input.tools as ChatOptions['tools'],
    };
    const messages = input.messages as import('../../providers/index.js').ChatMessage[];
    const strategy = input.strategy ?? 'default';
    const rawEnv = process.env;
    const failoverEnabled = isFailoverEnabled(rawEnv);

    // Build the candidate list. Without failover: just the resolved
    // provider (legacy behavior). With failover: the resolved provider
    // plus every other provider in the cascade order, skipping
    // duplicates and any providers in cooldown. Cap = total candidate
    // count; the loop can never iterate past it.
    const primary = this.resolveRuntimeProvider(input.provider, strategy);
    const candidates: RuntimeProvider[] = [primary];
    if (failoverEnabled && primary.name !== 'openai') {
      const seen = new Set<ProviderName>([primary.name as ProviderName]);
      for (const name of this.cascadeOrder) {
        if (seen.has(name)) continue;
        const candidate = this.providers.get(name);
        if (!candidate) continue;
        if (this.providerPolicy.isInCooldown(name)) continue;
        seen.add(name);
        candidates.push(candidate);
      }
    }

    let lastError: unknown;
    let failoverFrom: { name: ProviderName; reason: string; latencyMs?: number } | null = null;

    for (const candidate of candidates) {
      const started = Date.now();
      try {
        const isLocalRecovery = candidate.name === 'ollama' && failoverFrom?.name === 'openai';
        const localReason = isLocalRecovery
          ? (failoverFrom?.reason as 'account-credits-exhausted' | 'transport-unavailable')
          : undefined;
        const chosenOpts = isLocalRecovery
          ? {
              model: candidate.defaultModel(),
              maxTokens: offlineOutputTokens(opts.maxTokens),
              systemPrompt: buildOfflineFallbackPrompt(candidate.defaultModel(), opts.systemPrompt),
            }
          : opts;
        if (isLocalRecovery) {
          assertOfflineRequestFits(
            chosenOpts.systemPrompt!,
            messages,
            chosenOpts.maxTokens!,
            rawEnv,
          );
        }
        const response = await candidate.chat(messages, chosenOpts);
        if (isLocalRecovery && response.tool_calls?.length) {
          throw new AppError(
            'VALIDATION_ERROR',
            'Local offline mode cannot execute tools; no action was taken.',
            400,
          );
        }
        let output = response.content;
        // Successful response after a previous timeout — stamp the
        // failover + emit audit event so operator sees the automatic
        // recovery in chat output + security-audit chain.
        if (failoverFrom) {
          output = localReason
            ? `${output}\n\n${offlineFallbackNotice(localReason, response.model)}`
            : appendFailoverStamp(
                output,
                { name: candidate.name as ProviderName, model: response.model },
                failoverFrom,
              );
          try {
            const { writeSecurityAudit } = await import('../../infra/logging/security-audit.js');
            writeSecurityAudit(
              {
                action: 'provider.failover',
                status: 'allowed',
                details: {
                  from: failoverFrom.name,
                  to: candidate.name,
                  reason: failoverFrom.reason,
                  model: response.model,
                },
              },
              rawEnv,
            );
          } catch {
            // audit-log write must never block a successful response.
          }
        }
        return {
          id: `gen_${crypto.randomUUID ? crypto.randomUUID() : Math.random().toString(36).slice(2)}`,
          providerUsed: candidate.name as ProviderName,
          modelUsed: response.model,
          output,
          usage: response.tokens
            ? {
                inputTokens: response.tokens.prompt,
                outputTokens: response.tokens.completion,
                totalTokens: response.tokens.total,
                estimated: response.tokens.estimated,
              }
            : undefined,
          timingMs: Date.now() - started,
          ...(isLocalRecovery
            ? {
                trace: {
                  strategy,
                  requestedProvider: input.provider ?? 'auto',
                  attempts: [
                    {
                      provider: 'openai',
                      attempt: 1,
                      viaFallback: false,
                      ok: false,
                      errorCode: localReason!,
                      latencyMs: failoverFrom?.latencyMs ?? 0,
                    },
                    {
                      provider: 'ollama',
                      attempt: 1,
                      viaFallback: true,
                      ok: true,
                      latencyMs: Date.now() - started,
                    },
                  ],
                },
              }
            : {}),
        };
      } catch (err) {
        lastError = err;
        if (candidate.name === 'openai') {
          const reason = codexLocalFallbackReason(err);
          const local = this.getOfflineFallbackProvider(candidate.name, rawEnv);
          if (!failoverEnabled || !reason || !local || !isFreshUserExchange(messages)) throw err;
          failoverFrom = { name: 'openai', reason, latencyMs: Date.now() - started };
          candidates.push(local.provider);
          continue;
        }
        if (failoverFrom?.name === 'openai') throw err; // no retry or paid alternative after local failure
        // Non-timeout errors propagate immediately — auth failures,
        // 400 bad-request, validation errors would all fail the same
        // way on the next provider, so we don't waste a roundtrip.
        if (!failoverEnabled || !isTimeoutLikeError(err)) {
          throw err;
        }
        // Timeout-shape error — mark this provider as the failover
        // source for any subsequent successful candidate. Continue
        // to next candidate in the cascade.
        failoverFrom = {
          name: candidate.name as ProviderName,
          reason: 'timeout',
        };
        // Mark the provider as failed so subsequent unrelated calls
        // respect cooldown (existing policy behavior).
        this.providerPolicy.markFailure(candidate.name as ProviderName);
      }
    }

    // Cascade exhausted — propagate the last error so the caller sees
    // the original timeout rather than a generic "all failed" message.
    if (lastError) throw lastError;
    throw new AppError(
      'PROVIDER_UNAVAILABLE',
      'chat() — cascade exhausted with no candidates available',
      503,
    );
  }

  private async tryGenerateWithRetry(
    provider: RuntimeProvider,
    input: GenerateInput,
    trace: ProviderTraceAttempt[],
    viaFallback: boolean,
    retryCount = this.maxRetries,
  ): Promise<GenerateResult> {
    let attempt = 0;
    let lastError: unknown;

    while (attempt <= retryCount) {
      const started = Date.now();
      try {
        // Codex Round 6 P1 fix (PR #121): cost-cap + breaker gates
        // previously only ran in runTurnRuntime, so /v1/chat/generate
        // with mode: "provider-only" bypassed them entirely. Apply
        // here so provider-only is subject to the same protection.
        const { admitProviderCall } = await import('../../infra/runtime/circuit-breaker.js');
        admitProviderCall(provider.name);

        const out = await withProviderBudget({
          provider: provider.name,
          model: input.model ?? provider.defaultModel(),
          env: process.env,
          input: {
            input: input.input,
            messages: input.messages,
            system: input.systemPrompt,
            tools: input.tools,
          },
          outputTokens: input.options?.maxTokens,
          invoke: (maxTokens) =>
            provider.generate(
              maxTokens === undefined
                ? input
                : {
                    ...input,
                    options: { ...input.options, maxTokens },
                  },
            ),
          usage: (response) =>
            response.usage
              ? {
                  total:
                    response.usage.totalTokens ??
                    (response.usage.inputTokens !== undefined &&
                    response.usage.outputTokens !== undefined
                      ? response.usage.inputTokens + response.usage.outputTokens
                      : undefined),
                  estimated: response.usage.estimated,
                }
              : undefined,
        });
        const latencyMs = Date.now() - started;
        metrics.recordProviderCall(provider.name, true, latencyMs);
        this.providerPolicy.markSuccess(provider.name);
        // Record budget + breaker outcome
        try {
          const [{ recordProviderUsage }, { recordProviderOutcome }] = await Promise.all([
            import('../../infra/runtime/cost-cap.js'),
            import('../../infra/runtime/circuit-breaker.js'),
          ]);
          const usage = (out as { usage?: { inputTokens?: number; outputTokens?: number } }).usage;
          const inTok = usage?.inputTokens ?? 0;
          const outTok = usage?.outputTokens ?? 0;
          if (inTok > 0 || outTok > 0) {
            recordProviderUsage(provider.name, inTok, outTok);
          }
          recordProviderOutcome(provider.name, true);
        } catch {
          // best-effort; never break orchestration
        }
        trace.push({
          attempt: attempt + 1,
          provider: provider.name,
          viaFallback,
          ok: true,
          latencyMs,
        });
        return out;
      } catch (error) {
        const latencyMs = Date.now() - started;
        metrics.recordProviderCall(provider.name, false, latencyMs);
        if (!(provider.name === 'openai' && codexLocalFallbackReason(error))) {
          this.providerPolicy.markFailure(provider.name);
        }
        // Codex Round 6 P1 fix (PR #122): only count TRANSIENT failures
        // against the breaker. A validation/4xx burst must not trip it
        // and force unrelated healthy requests to fail fast.
        // isRetryable already distinguishes PROVIDER_TIMEOUT /
        // PROVIDER_UNAVAILABLE / PROVIDER_RATE_LIMIT from permanent
        // errors — reuse that classification.
        try {
          const { recordProviderOutcome } = await import('../../infra/runtime/circuit-breaker.js');
          const budgetDenied =
            error instanceof AppError && error.details?.source === 'provider-budget';
          recordProviderOutcome(provider.name, false, process.env, Date.now(), {
            countAsTrip: isRetryable(error) && !budgetDenied,
          });
        } catch {
          /* best-effort */
        }
        const publicError = projectPublicOperationError(error);
        trace.push({
          attempt: attempt + 1,
          provider: provider.name,
          viaFallback,
          ok: false,
          latencyMs,
          errorCode: publicError.code,
          errorMessage: publicError.message,
        });
        lastError = error;
        if (!isRetryable(error) || attempt === retryCount || provider.name === 'openai') {
          break;
        }

        const backoffMs = Math.min(300 * 2 ** attempt + Math.floor(Math.random() * 100), 2000);
        await sleep(backoffMs);
        attempt += 1;
      }
    }

    throw lastError instanceof Error
      ? lastError
      : new AppError('INTERNAL_ERROR', 'Unknown generate error', 500);
  }

  public async generate(
    input: GenerateInput & { provider?: 'auto' | ProviderName },
  ): Promise<GenerateResult> {
    if (MEMPHIS_SAFE_MODE.read(process.env).toLowerCase() === 'true') {
      throw new AppError(
        'PERMISSION_DENIED',
        'forbidden in safe mode: generation is disabled',
        403,
      );
    }
    let primary: RuntimeProvider | undefined;
    const trace: ProviderTraceAttempt[] = [];

    try {
      primary = this.resolveProvider(input.provider, input.strategy ?? 'default');
      const out = await this.tryGenerateWithRetry(primary, input, trace, false);
      return {
        ...out,
        trace: {
          strategy: input.strategy ?? 'default',
          requestedProvider: input.provider ?? 'auto',
          attempts: trace,
        },
      };
    } catch (primaryError) {
      const requested =
        input.provider && input.provider !== 'auto' ? input.provider : this.currentDefaultProvider;
      if (primary?.name === 'openai' || requested === 'openai') {
        const reason = codexLocalFallbackReason(primaryError);
        const local = this.getOfflineFallbackProvider('openai');
        const messages =
          input.messages ?? (input.input ? [{ role: 'user' as const, content: input.input }] : []);
        if (!reason || !local || !isFreshUserExchange(messages)) throw primaryError;
        const model = local.provider.defaultModel();
        const systemPrompt = buildOfflineFallbackPrompt(model, input.systemPrompt);
        const maxTokens = offlineOutputTokens(input.options?.maxTokens);
        assertOfflineRequestFits(systemPrompt, messages, maxTokens, process.env);
        const out = await this.tryGenerateWithRetry(
          local.provider,
          {
            ...input,
            model,
            tools: undefined,
            systemPrompt,
            options: { ...input.options, maxTokens },
          },
          trace,
          true,
          0,
        );
        return {
          ...out,
          output: `${out.output}\n\n${offlineFallbackNotice(reason, model)}`,
          trace: {
            strategy: input.strategy ?? 'default',
            requestedProvider: input.provider ?? 'auto',
            attempts: trace,
          },
        };
      }
      const fallbackName = this.deps.fallbackProvider;
      if (!fallbackName) {
        throw primaryError;
      }

      const fallback = this.providers.get(fallbackName);
      if (!fallback) {
        throw primaryError;
      }

      if (this.providerPolicy.isInCooldown(fallbackName)) {
        throw new AppError(
          'PROVIDER_UNAVAILABLE',
          `Fallback provider in cooldown: ${fallbackName}`,
          503,
        );
      }

      if (primary && fallback.name === primary.name) {
        throw primaryError;
      }

      const out = await this.tryGenerateWithRetry(fallback, input, trace, true);
      return {
        ...out,
        trace: {
          strategy: input.strategy ?? 'default',
          requestedProvider: input.provider ?? 'auto',
          attempts: trace,
        },
      };
    }
  }

  /**
   * Per-provider health, with credential state reported alongside.
   *
   * `ok` is deliberately left as `provider.healthCheck()` reports it —
   * the adapters' `isAvailable()` is a tautology over `isConfigured()`
   * (journal-633), so `ok: true` means "a key is present", not "the
   * provider answered". Rather than change that contract here (it is
   * consumed by cascade logic and by the TUI status line), we add
   * `credentialState` so an operator can tell a working provider from
   * one that is merely configured.
   *
   * The credential is resolved the same way the provider itself resolves
   * it — vault first, then plaintext — so the reported state reflects
   * the key that would actually be used, not a different env var.
   */
  public async providersHealth() {
    const providerList = [...this.providers.values()];
    // Promise.resolve().then also captures a provider that throws synchronously.
    const checks = await Promise.allSettled(
      providerList.map((provider) => Promise.resolve().then(() => provider.healthCheck())),
    );
    return checks.map((result, idx) => {
      const provider = providerList[idx];
      let health: ReturnType<typeof projectProviderHealth>;
      try {
        health =
          result.status === 'fulfilled'
            ? projectProviderHealth(provider.name, result.value)
            : { name: provider.name, ok: false, ...providerHealthErrorFailure(result.reason) };
      } catch {
        // A malformed result/getter cannot make the public status route throw
        // raw adapter text or copy an arbitrary object into its response.
        health = {
          name: provider.name,
          ok: false,
          ...providerHealthFailure('PROVIDER_HEALTH_FAILED'),
        };
      }

      // Local and Codex-auth providers need no Memphis API credential. Avoid
      // inspecting vault/env material for those providers at all.
      if (!PROVIDERS_REQUIRING_CREDENTIAL.has(provider.name)) return health;
      try {
        const credentialState = classifyProviderCredential(resolveProviderKey(provider.name));
        if (credentialState === 'present') return { ...health, credentialState };
        // Keep the actual measured health result and a verified transport
        // failure; report credential issues alongside, not as invented auth.
        if (
          health.errorCode &&
          !health.ok &&
          !['PROVIDER_UNAVAILABLE', 'PROVIDER_NOT_CONFIGURED', 'PROVIDER_HEALTH_FAILED'].includes(
            health.errorCode,
          )
        ) {
          return { ...health, credentialState };
        }
        return {
          ...health,
          credentialState,
          ...providerHealthFailure(
            credentialState === 'missing'
              ? 'PROVIDER_CREDENTIAL_MISSING'
              : 'PROVIDER_CREDENTIAL_PLACEHOLDER',
          ),
        };
      } catch {
        // An unavailable credential check is not proof of a missing key.
        return health.ok || !health.errorCode
          ? { ...health, ...providerHealthFailure('PROVIDER_CREDENTIAL_STATUS_UNAVAILABLE') }
          : health;
      }
    });
  }

  /**
   * Per-provider model inventory. For live providers (ollama with /api/tags,
   * anthropic with static list, etc.) returns whatever listModels() exposes.
   * Providers that are unreachable return an empty array rather than throwing.
   */
  public async providersModels(): Promise<Record<string, string[]>> {
    const entries = [...this.providers.entries()];
    const results = await Promise.allSettled(
      entries.map(async ([name, provider]) => [name, await provider.listModels()] as const),
    );
    const out: Record<string, string[]> = {};
    for (let i = 0; i < results.length; i += 1) {
      const result = results[i];
      const [name] = entries[i];
      out[name] = result.status === 'fulfilled' ? result.value[1] : [];
    }
    return out;
  }

  /**
   * Returns the configured primary provider name.
   * Used by doctor-v2 Tier A (Architecture Health) checks.
   */
  public getPrimaryProvider(): ProviderName {
    return this.currentDefaultProvider;
  }

  /**
   * Returns the configured fallback provider name, or undefined if none.
   * Used by doctor-v2 Tier A (Architecture Health) checks.
   */
  public getFallbackProvider(): ProviderName | undefined {
    return this.deps.fallbackProvider;
  }

  /**
   * Returns the internal ProviderPolicy for read-only inspection.
   * Used by doctor-v2 Tier A (Architecture Health) checks.
   */
  public getProviderPolicy(): ProviderPolicy {
    return this.providerPolicy;
  }
}
