import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import {
  evaluateWorkOutcome,
  parseAcceptanceContract,
  responseDeclaresInability,
} from '../../src/infra/work/outcome-contract.js';

function response(output: string) {
  return { output };
}

describe('work outcome contract', () => {
  it('never equates a finished turn without evidence with a verified objective', () => {
    const outcome = evaluateWorkOutcome({
      payload: { input: 'say hello' },
      response: response('Hello! How can I help?'),
    });
    expect(outcome).toEqual({
      turnFinished: true,
      stepCompleted: true,
      objective: 'unverified',
      reasons: ['no_acceptance_evidence'],
    });
  });

  it('marks a first-person refusal as not-satisfied (the 2026-11-16 probe wording)', () => {
    const output = 'I cannot create the file because I only have read access.';
    expect(responseDeclaresInability(output)).toBe(true);
    const outcome = evaluateWorkOutcome({
      payload: { input: 'Create the fixture file and verify it' },
      response: response(output),
    });
    expect(outcome.objective).toBe('not-satisfied');
    expect(outcome.reasons).toEqual(['response_declares_inability']);
    expect(outcome.turnFinished).toBe(true);
    expect(outcome.stepCompleted).toBe(true);
  });

  it('does not treat an explanation about limitations as a refusal', () => {
    for (const output of [
      'You cannot delete the file while the daemon is running; stop the unit first.',
      'The guard cannot write to a read-only mount; that is why the error appears.',
      '[local-fallback] No LLM configured — runtime is alive but cannot answer substantively.',
    ]) {
      expect(responseDeclaresInability(output)).toBe(false);
      expect(
        evaluateWorkOutcome({ payload: {}, response: response(output) }).objective,
      ).toBe('unverified');
    }
  });

  it('verifies an explicit acceptance contract against files and answer text', () => {
    const dir = mkdtempSync(join(tmpdir(), 'memphis-outcome-acceptance-'));
    const file = join(dir, 'fixture.txt');
    writeFileSync(file, 'created');
    const outcome = evaluateWorkOutcome({
      payload: {
        input: 'create fixture',
        acceptance: { filesExist: [file], responseContains: ['created'] },
      },
      response: response('Done — the fixture was created.'),
    });
    expect(outcome.objective).toBe('verified');
    expect(outcome.reasons).toEqual(['acceptance:all_checks_passed']);
  });

  it('fails the objective when acceptance evidence is missing', () => {
    const dir = mkdtempSync(join(tmpdir(), 'memphis-outcome-missing-'));
    const missing = join(dir, 'absent.txt');
    const outcome = evaluateWorkOutcome({
      payload: { acceptance: { filesExist: [missing], responseContains: ['created'] } },
      response: response('I cannot create the file because I only have read access.'),
    });
    expect(outcome.objective).toBe('not-satisfied');
    expect(outcome.reasons).toContain(`acceptance.file_missing:${missing}`);
    expect(outcome.reasons).toContain('acceptance.response_missing:created');
  });

  it('lets passing acceptance evidence win over refusal-like prose', () => {
    const dir = mkdtempSync(join(tmpdir(), 'memphis-outcome-evidence-'));
    const file = join(dir, 'fixture.txt');
    writeFileSync(file, 'x');
    const outcome = evaluateWorkOutcome({
      payload: { acceptance: { filesExist: [file] } },
      response: response('I cannot normally create files here, but the fixture now exists.'),
    });
    expect(outcome.objective).toBe('verified');
  });

  it('parses only well-formed acceptance contracts', () => {
    expect(parseAcceptanceContract(undefined)).toBeNull();
    expect(parseAcceptanceContract({})).toBeNull();
    expect(parseAcceptanceContract({ filesExist: [''] })).toBeNull();
    expect(parseAcceptanceContract({ filesExist: ['/tmp/a'], responseContains: ['ok'] })).toEqual({
      filesExist: ['/tmp/a'],
      responseContains: ['ok'],
    });
  });
});
