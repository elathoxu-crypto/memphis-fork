// Runtime request budgets, not a model's advertised maximum. Operator limits
// may narrow the installed model's known context; they must never widen it.
export const OLLAMA_DEFAULT_NUM_CTX = 8192;

function positiveInteger(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

export function configuredOllamaNumCtx(env: NodeJS.ProcessEnv): number | undefined {
  const value = positiveInteger(Number(env.OLLAMA_NUM_CTX));
  return value !== undefined && value >= 512 && value <= 131072 ? value : undefined;
}

export function configuredOllamaNumPredict(env: NodeJS.ProcessEnv): number | undefined {
  const value = positiveInteger(Number(env.OLLAMA_NUM_PREDICT_OFFLINE));
  return value !== undefined && value >= 64 && value <= 32768 ? value : undefined;
}

export function ollamaModelContext(model: unknown): number | undefined {
  if (typeof model !== 'object' || model === null) return undefined;
  const details = (model as { details?: unknown }).details;
  if (typeof details !== 'object' || details === null) return undefined;
  return positiveInteger((details as { context_length?: unknown }).context_length);
}

/** Older Ollama servers publish maximum model context only in /api/show. */
export function ollamaShowContext(payload: unknown): number | undefined {
  const direct = ollamaModelContext(payload);
  if (direct !== undefined) return direct;
  if (typeof payload !== 'object' || payload === null) return undefined;
  const info = (payload as { model_info?: unknown }).model_info;
  if (typeof info !== 'object' || info === null || Array.isArray(info)) return undefined;
  const record = info as Record<string, unknown>;
  const architecture = record['general.architecture'];
  if (typeof architecture === 'string')
    return positiveInteger(record[`${architecture}.context_length`]);
  const candidates = Object.entries(record).filter(([key]) => key.endsWith('.context_length'));
  return candidates.length === 1 ? positiveInteger(candidates[0]?.[1]) : undefined;
}

/** A verified installed model limit narrows the configured request budget. */
export function resolveOllamaContextLimit(
  rawEnv: NodeJS.ProcessEnv,
  modelContext?: number,
): number | undefined {
  const configured = configuredOllamaNumCtx(rawEnv);
  const installed = positiveInteger(modelContext);
  return installed === undefined
    ? configured
    : Math.min(configured ?? OLLAMA_DEFAULT_NUM_CTX, installed);
}

export function resolveOllamaRequestContext(
  rawEnv: NodeJS.ProcessEnv,
  requested?: number,
  modelContext?: number,
): number {
  const configured = configuredOllamaNumCtx(rawEnv);
  const value = positiveInteger(requested);
  const explicit = value !== undefined && value >= 512 && value <= 131072 ? value : undefined;
  return Math.min(
    explicit ?? configured ?? OLLAMA_DEFAULT_NUM_CTX,
    configured ?? Number.MAX_SAFE_INTEGER,
    positiveInteger(modelContext) ?? Number.MAX_SAFE_INTEGER,
  );
}

/** Only literal loopback is safe for automatic local fallback. */
export function isLoopbackOllamaUrl(rawUrl?: string): boolean {
  const url = rawUrl?.trim() || 'http://127.0.0.1:11434';
  const match = /^http:\/\/(?:127\.0\.0\.1|\[::1\])(?::([0-9]{1,5}))?\/?$/.exec(url);
  if (!match) return false;
  return match[1] === undefined || (Number(match[1]) > 0 && Number(match[1]) <= 65535);
}
