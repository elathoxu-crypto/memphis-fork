import { resolveOllamaContextLimit } from './ollama-context.js';
import { readAccountModelCatalog, resolveCodexModel } from './openai-codex/client.js';

export type ModelCapabilitySnapshot = {
  contextWindowTokens: number;
  supportsStreaming: boolean;
  supportsVision: boolean;
  source: 'heuristic';
};

function openAiCompatibleCapabilities(model: string): ModelCapabilitySnapshot {
  const normalized = model.toLowerCase();

  let contextWindowTokens = 8192;
  if (
    normalized.includes('gpt-4.1') ||
    normalized.includes('gpt-4o') ||
    normalized.includes('o1') ||
    normalized.includes('glm-4')
  ) {
    contextWindowTokens = 128000;
  } else if (normalized.includes('gpt-3.5')) {
    contextWindowTokens = 16385;
  }

  const supportsVision =
    normalized.includes('vision') ||
    normalized.includes('gpt-4o') ||
    normalized.includes('omni') ||
    normalized.includes('claude-3') ||
    normalized.includes('llava') ||
    normalized.includes('glm-4v');

  return {
    contextWindowTokens,
    supportsStreaming: true,
    supportsVision,
    source: 'heuristic',
  };
}

function ollamaCapabilities(
  model: string,
  rawEnv: NodeJS.ProcessEnv,
  installedModelContext?: number,
): ModelCapabilitySnapshot | undefined {
  const contextWindowTokens = resolveOllamaContextLimit(rawEnv, installedModelContext);
  if (contextWindowTokens === undefined) return undefined;
  const normalized = model.toLowerCase();
  const supportsVision =
    normalized.includes('llava') ||
    normalized.includes('vision') ||
    normalized.includes('moondream');

  return {
    contextWindowTokens,
    supportsStreaming: true,
    supportsVision,
    source: 'heuristic',
  };
}

function minimaxCapabilities(model: string): ModelCapabilitySnapshot {
  // Updated 2026-07-07 to keep runtime route, CLI `models list`, and
  // provider introspection on the same source of truth. MiniMax-M3 is
  // published as a native multimodal 1M-context model; M2-family models
  // remain at 200k. The 32k fallback covers M1 + Text-01 + anything
  // else not explicitly listed.
  const normalized = model.toLowerCase();

  // M3 family, any point release and any suffix.
  //
  // 2026-10-01: this was `/^(minimax-)?m3$/i`, anchored at both ends, so
  // it only matched the bare name and the then-configured Preview alias
  // fell through to the 32k default. The GA id is now
  // `MiniMax-M3.1-Flash`; the alias remains a migration-only match. A 31x
  // understatement of the window is what makes long sessions die early,
  // and a false `supportsVision` is what makes an image get routed to a
  // text-only path.
  //
  // The 32k figure was a *fallback*, not a measurement — the window was
  // never probed. Re-measured live on 2026-10-24: a 999_209-token prompt
  // was accepted (HTTP 200) and a 1_530_000-token prompt was rejected
  // with "invalid params, context window exceeds limit (2013)". That
  // brackets the real limit at 1_000_000, matching the vendor docs
  // ("MiniMax-M3.1-Flash | 1,000,000" in
  // platform.minimax.io/docs/api-reference/text-openai-api.md).
  //
  // The family match is deliberately prefix-based rather than an
  // enumerated list: MiniMax ships point releases and preview suffixes
  // faster than this table gets updated, and every one of them inherits
  // the family's window. An unrecognised name still falls through to the
  // conservative 32k default below, so widening the pattern cannot make
  // an unknown model look capable.
  if (/^(minimax-)?m3(\.\d+)*([.-][a-z0-9]+)*$/i.test(model)) {
    return {
      contextWindowTokens: 1000000,
      supportsStreaming: true,
      supportsVision: true,
      source: 'heuristic',
    };
  }
  // The M4 family is 1M and multimodal as well, and "MiniMax-M4"
  // contains neither "m3" nor "m2" — a family test that only knew the
  // old names would answer 32k for a model that takes a million
  // tokens. DeepSeek-Flash, served by the same platform, is 1M too.
  if (/^(minimax-)?m4([.-][a-z0-9]+)*$/i.test(model) || /^deepseek-flash$/i.test(model)) {
    return {
      contextWindowTokens: 1000000,
      supportsStreaming: true,
      supportsVision: true,
      source: 'heuristic',
    };
  }
  // abab-6.5s is the shortest-context variant in the legacy abab
  // family (per old docs); keep the explicit override.
  if (normalized.includes('abab6.5s')) {
    return {
      contextWindowTokens: 16384,
      supportsStreaming: true,
      supportsVision: false,
      source: 'heuristic',
    };
  }
  // M2 family (M2, M2.1, M2.5, M2.7 + their -highspeed variants) and
  // m2-her: 200k input window. Regex matches both the `MiniMax-M2`
  // capitalization Memphis sends and the docs' lowercase form.
  // M2 family: `M2`, `M2.1`, `M2.5`, `M2.7`, their `-highspeed` variants,
  // and `m2-her`. Point releases and suffixes are matched by prefix, same
  // reasoning as the M3 branch above.
  if (/^(minimax-)?m2(\.\d+)*([.-][a-z0-9]+)*$/i.test(model)) {
    return {
      contextWindowTokens: 200000,
      supportsStreaming: true,
      supportsVision: false,
      source: 'heuristic',
    };
  }
  // M1 + Text-01 + the remaining legacy chat surfaces: 32k.
  return {
    contextWindowTokens: 32000,
    supportsStreaming: true,
    supportsVision: false,
    source: 'heuristic',
  };
}

function deepseekCapabilities(model: string): ModelCapabilitySnapshot {
  const normalized = model.toLowerCase();
  // api.deepseek.com serves `deepseek-flash` (served by
  // DeepSeek-V4.1-Flash) and `deepseek-v4-pro`. Both have a 1M context
  // window; only `deepseek-flash` takes image input.
  if (normalized.includes('v4-pro')) {
    return {
      contextWindowTokens: 1048576,
      supportsStreaming: true,
      supportsVision: false,
      source: 'heuristic',
    };
  }
  return {
    contextWindowTokens: 1048576,
    supportsStreaming: true,
    supportsVision: true,
    source: 'heuristic',
  };
}

function anthropicCapabilities(model: string): ModelCapabilitySnapshot {
  const normalized = model.toLowerCase();
  const isOpus = normalized.includes('opus');
  return {
    contextWindowTokens: isOpus ? 200000 : 200000,
    supportsStreaming: true,
    supportsVision: true,
    source: 'heuristic',
  };
}

/**
 * Documented context window of the Codex model family. OpenAI documents
 * 1,050,000 for every Codex chat model; it only bounds the account grant from
 * above, because the account grant is what the server actually enforces.
 */
const CODEX_FAMILY_CONTEXT_WINDOW = 1_050_000;

/**
 * Codex model ids Memphis recognises even when the account catalog is not
 * available (the Codex CLI has not run on this machine yet). Whenever the
 * catalog exists it is authoritative and covers models released after this
 * code was written.
 */
// Luna's API ceiling is documented at https://developers.openai.com/api/docs/models/gpt-6-luna.
const CODEX_FAMILY_MODELS = new Set(['gpt-6-astra', 'gpt-5.6-sol', 'gpt-6.1-sol', 'gpt-6-luna']);

function openAiCodexCapabilities(
  model: string,
  rawEnv: NodeJS.ProcessEnv,
): ModelCapabilitySnapshot | undefined {
  const resolved = resolveCodexModel(model).model;
  const accountModel = readAccountModelCatalog(rawEnv)?.find((entry) => entry.slug === resolved);
  const account = accountModel?.accountContextWindow;
  if (account !== undefined) {
    // The catalog names the models this workspace may use and the window
    // each one was granted. Reading it here means the FIRST request of a
    // conversation is already trimmed to the real ceiling, instead of
    // waiting for the server to report it after a turn has been sent.
    return {
      contextWindowTokens: Math.min(CODEX_FAMILY_CONTEXT_WINDOW, account),
      supportsStreaming: true,
      // This adapter currently forwards text and Memphis tool calls.
      supportsVision: false,
      source: 'heuristic',
    };
  }
  // No catalog on this machine: fall back to the documented ceiling for the
  // codex families Memphis ships presets for. An unknown model id gets no
  // capability at all, which leaves trimming to the server-reported value.
  // A malformed grant for a known catalog entry must not silently become
  // the (usually larger) API ceiling.
  if (accountModel !== undefined || !CODEX_FAMILY_MODELS.has(resolved)) {
    return undefined;
  }
  return {
    contextWindowTokens: CODEX_FAMILY_CONTEXT_WINDOW,
    supportsStreaming: true,
    supportsVision: false,
    source: 'heuristic',
  };
}

export function resolveModelCapabilitySnapshot(
  provider: string,
  model: string,
  rawEnv: NodeJS.ProcessEnv = process.env,
  installedOllamaModelContext?: number,
): ModelCapabilitySnapshot | undefined {
  if (!provider.trim() || !model.trim()) return undefined;

  switch (provider) {
    case 'openai':
      return openAiCodexCapabilities(model, rawEnv);
    case 'anthropic':
      return anthropicCapabilities(model);
    case 'local-fallback':
      return {
        contextWindowTokens: 2048,
        supportsStreaming: false,
        supportsVision: false,
        source: 'heuristic',
      };
    case 'ollama':
      return ollamaCapabilities(model, rawEnv, installedOllamaModelContext);
    case 'minimax':
      return minimaxCapabilities(model);
    case 'deepseek':
      return deepseekCapabilities(model);
    case 'shared-llm':
    case 'decentralized-llm':
    case 'glm':
      return openAiCompatibleCapabilities(model);
    default:
      return undefined;
  }
}
