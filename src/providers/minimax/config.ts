/** Stable MiniMax defaults; explicit operator model selections remain authoritative. */
export const DEFAULT_MINIMAX_MODEL = 'MiniMax-M4';

/**
 * The M3.1-Flash id is its own constant, never an alias of the default
 * model. Two things key on it: the preview alias normalizes to it, and the
 * family predicates that decide the request shape match it. Aliasing it to
 * DEFAULT_MINIMAX_MODEL would move the preview alias onto whatever model
 * happens to be the default (2026-12-21: it moved onto MiniMax-M4 and
 * the M3.1-Flash id stopped being recognized).
 */
export const MINIMAX_M31_FLASH_MODEL = 'MiniMax-M3.1-Flash';
export const MINIMAX_M4_MODEL = 'MiniMax-M4';

/**
 * DeepSeek V4.1 Flash, served by MiniMax's platform as a third-party
 * model (the operator's M Plan includes it). Same endpoint and credential
 * as the MiniMax models, so it is listed with them.
 */
export const MINIMAX_DEEPSEEK_FLASH_MODEL = 'DeepSeek-Flash';

export const MINIMAX_REASONING_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'] as const;
export type MinimaxReasoningEffort = (typeof MINIMAX_REASONING_EFFORTS)[number];

// The API defaults to max. Memphis uses an explicit, configurable budget, so
// the unset case is `medium` — the balanced setting. Raising it is an
// operator decision (MINIMAX_REASONING_EFFORT), not a silent default.
export const DEFAULT_MINIMAX_REASONING_EFFORT: MinimaxReasoningEffort = 'medium';
export const DEFAULT_MINIMAX_MAX_COMPLETION_TOKENS = 32_768;
export const MAX_MINIMAX_COMPLETION_TOKENS = 524_288;

/**
 * Per-model output ceiling, in tokens.
 *
 * The ceiling is not a promise of how much is generated — it is the point
 * above which the provider refuses the request with HTTP 400. Measured
 * against api.minimax.io on 2026-12-21:
 *   MiniMax-M4       -> 262144 ("does not support max tokens > 262144")
 *   DeepSeek-Flash   -> 393216 ("does not support max tokens > 393216")
 *   MiniMax-M3.1-Flash -> 524288 (documented 512K)
 * A single shared ceiling would let a request that M4 rejects through the
 * local clamp, so the clamp follows the model.
 */
export const MINIMAX_OUTPUT_CEILINGS: Record<string, number> = {
  [MINIMAX_M31_FLASH_MODEL]: 524_288,
  [MINIMAX_M4_MODEL]: 262_144,
  [MINIMAX_DEEPSEEK_FLASH_MODEL]: 393_216,
};

/**
 * The output ceiling that applies to one model id.
 *
 * MiniMax serves several model families from one endpoint and they do not
 * share a ceiling: M4 refuses more than 262 144 output tokens ("invalid
 * params, model[MiniMax-M4] does not support max tokens > 262144
 * (2013)"), DeepSeek-Flash refuses more than 393 216, and M3.1-Flash
 * allows 524 288. Measured against api.minimax.io on 2026-12-21.
 *
 * A shared ceiling would let a request the provider rejects through the
 * local clamp, so the clamp follows the model.
 */
export function minimaxOutputCeiling(model: string): number {
  const normalized = model.trim().toLowerCase();
  if (normalized.startsWith('minimax-m4')) return MINIMAX_OUTPUT_CEILINGS[MINIMAX_M4_MODEL]!;
  if (normalized.startsWith('deepseek-flash'))
    return MINIMAX_OUTPUT_CEILINGS[MINIMAX_DEEPSEEK_FLASH_MODEL]!;
  return MINIMAX_OUTPUT_CEILINGS[MINIMAX_M31_FLASH_MODEL]!;
}

/**
 * True for the models that take the adaptive-thinking request shape
 * (`thinking: { type: 'adaptive' }` plus an explicit reasoning effort and
 * `max_completion_tokens`).
 *
 * MiniMax-M3.1-Flash always did, and MiniMax-M4 needs it: on the legacy
 * shape (temperature + max_tokens) M4 answers with no reasoning content
 * at all (measured 2026-12-21: 3 completion tokens, no
 * reasoning_content), because that shape never asks for thinking.
 * DeepSeek-Flash thinks either way — it defaults to thinking on — but
 * the modern shape is what lets the effort be set.
 */
export function usesMinimaxThinkingPayload(model: string): boolean {
  const normalized = model.trim().toLowerCase();
  if (normalized.startsWith('minimax-m4')) return true;
  if (normalized.startsWith('deepseek-flash')) return true;
  return normalized === 'minimax-m3.1-flash' || normalized === 'minimax-m3.1-flash-preview';
}

export function resolveMinimaxReasoningEffort(value: unknown): MinimaxReasoningEffort {
  if (value === undefined) return DEFAULT_MINIMAX_REASONING_EFFORT;
  if (
    typeof value === 'string' &&
    MINIMAX_REASONING_EFFORTS.includes(value as MinimaxReasoningEffort)
  ) {
    return value as MinimaxReasoningEffort;
  }
  throw new Error('MiniMax reasoning effort must be low, medium, high, xhigh, or max');
}
