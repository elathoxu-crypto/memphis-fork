import { statSync } from 'node:fs';

import type { GenerateResponse } from '../http/contracts.js';

/** Whether the requested objective has evidence of being met. */
export type ObjectiveStatus = 'verified' | 'unverified' | 'not-satisfied';

/**
 * Durable outcome of one worker step.
 *
 * Three different things are kept apart on purpose:
 *
 * - `turnFinished` — the model's own answer reached its end (a valid
 *   generate response came back);
 * - `stepCompleted` — the worker finished executing the item;
 * - `objective` — whether the *requested objective* has evidence of being
 *   met. A finished assistant turn proves nothing about this: `unverified`
 *   means exactly "no evidence either way", `not-satisfied` means the model
 *   declared it could not do it or an acceptance check failed.
 *
 * Only `objective === 'verified'` (an acceptance check passed) or `verified`
 * is reported as a verified objective; `unverified` must never be read as
 * "objective met".
 */
export interface WorkOutcome {
  turnFinished: boolean;
  stepCompleted: boolean;
  objective: ObjectiveStatus;
  /** Machine-readable reasons behind `objective`. */
  reasons: string[];
}

/**
 * Optional acceptance evidence attached to a work payload under
 * `payload.acceptance`. When present, it is the only thing that can lift the
 * objective to `verified` (or fail it).
 */
export interface AcceptanceContract {
  /** Files that must exist (and not be directories) after the work finishes. */
  filesExist?: string[];
  /** Substrings that must appear in the final answer. */
  responseContains?: string[];
}

export function parseAcceptanceContract(value: unknown): AcceptanceContract | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const raw = value as Record<string, unknown>;
  const filesExist = Array.isArray(raw.filesExist)
    ? raw.filesExist.filter(
        (item): item is string => typeof item === 'string' && item.trim().length > 0,
      )
    : [];
  const responseContains = Array.isArray(raw.responseContains)
    ? raw.responseContains.filter((item): item is string => typeof item === 'string' && item.length > 0)
    : [];
  if (filesExist.length === 0 && responseContains.length === 0) return null;
  return {
    ...(filesExist.length > 0 ? { filesExist } : {}),
    ...(responseContains.length > 0 ? { responseContains } : {}),
  };
}

const ACTION_VERBS =
  '(?:create|write|save|modify|delete|remove|move|copy|rename|execute|run|access|open|change|update|edit|install|send|make|build|generate|attach|upload|download|perform|complete|produce|provide|set)';

/**
 * Conservative first-person statements that the model could not perform the
 * requested action (the 2026-11-16 probe: "I cannot create the file because
 * I only have read access."). Only first-person phrasings are matched so a
 * model *explaining* a limitation ("you cannot delete the file while …") is
 * not treated as a refusal.
 */
const REFUSAL_PATTERNS: RegExp[] = [
  new RegExp(
    `\\bi(?:'m| am)?\\s+(?:cannot|can['’]t|can not|(?:am\\s+)?unable to|(?:am\\s+)?not able to|won['’]t be able to)\\s+${ACTION_VERBS}\\b`,
    'i',
  ),
  new RegExp(
    `\\bwe(?:'re| are)?\\s+(?:cannot|can['’]t|can not|(?:are\\s+)?unable to|(?:are\\s+)?not able to)\\s+${ACTION_VERBS}\\b`,
    'i',
  ),
  /\b(?:i|we)\s+(?:do not|don['’]t)\s+have\s+(?:the\s+)?(?:access|permission|permissions|ability|capability|capabilities|tools?|rights?)\b/i,
  /\b(?:i|we)\s+only\s+have\s+read(?:-only)?\s+access\b/i,
];

/** True when the final answer states the model could not perform the action. */
export function responseDeclaresInability(output: string): boolean {
  return REFUSAL_PATTERNS.some((pattern) => pattern.test(output));
}

/**
 * Evaluate a finished `chat.generate` response against the work payload.
 *
 * - With an `acceptance` contract, every check must pass for `verified`;
 *   any failure is `not-satisfied` (positive evidence beats prose).
 * - Without one, a first-person inability statement is `not-satisfied`,
 *   and everything else is `unverified` — a finished turn without evidence
 *   is not a verified objective.
 */
export function evaluateWorkOutcome(input: {
  payload: Record<string, unknown>;
  response: Pick<GenerateResponse, 'output'>;
}): WorkOutcome {
  const base = { turnFinished: true, stepCompleted: true };
  const acceptance = parseAcceptanceContract(input.payload.acceptance);

  if (acceptance) {
    const reasons: string[] = [];
    let allPassed = true;
    for (const file of acceptance.filesExist ?? []) {
      let ok = false;
      try {
        ok = statSync(file).isFile();
      } catch {
        ok = false;
      }
      if (!ok) {
        allPassed = false;
        reasons.push(`acceptance.file_missing:${file}`);
      }
    }
    for (const needle of acceptance.responseContains ?? []) {
      if (!input.response.output.includes(needle)) {
        allPassed = false;
        reasons.push(`acceptance.response_missing:${needle}`);
      }
    }
    return {
      ...base,
      objective: allPassed ? 'verified' : 'not-satisfied',
      reasons: allPassed ? ['acceptance:all_checks_passed'] : reasons,
    };
  }

  if (responseDeclaresInability(input.response.output)) {
    return { ...base, objective: 'not-satisfied', reasons: ['response_declares_inability'] };
  }

  return { ...base, objective: 'unverified', reasons: ['no_acceptance_evidence'] };
}
