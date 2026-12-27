import { describe, expect, it } from 'vitest';

import { AppError, errorTemplates, formatCliError, toAppError } from '../../src/core/errors.js';

describe('errors mapping', () => {
  it('passes through AppError', () => {
    const err = new AppError('VALIDATION_ERROR', 'bad input', 400);
    expect(toAppError(err)).toBe(err);
  });

  it('maps provider config errors', () => {
    const mapped = toAppError(new Error('Provider not configured: x'));
    expect(mapped.code).toBe('PROVIDER_UNAVAILABLE');
    expect(mapped.statusCode).toBe(503);
  });

  it('maps unknown errors to internal', () => {
    const mapped = toAppError(new Error('random'));
    expect(mapped.code).toBe('INTERNAL_ERROR');
    expect(mapped.statusCode).toBe(500);
  });

  it('creates actionable missing .env errors', () => {
    const err = errorTemplates.missingEnv({ missingKeys: ['DEFAULT_PROVIDER'] });
    expect(err.code).toBe('MISSING_ENV');
    expect(err.suggestion).toContain('.env.example');
  });

  it('maps network failures to actionable errors', () => {
    const error = new Error('fetch failed');
    const mapped = toAppError(error);
    expect(mapped.code).toBe('NETWORK_ERROR');
    expect(mapped.suggestion).toContain('service is running');
  });

  it('never exposes a raw exception or stack, even in verbose mode', () => {
    const error = new Error('SYNTHETIC_RAW_ERROR', { cause: new Error('SYNTHETIC_RAW_CAUSE') });
    error.stack = 'SYNTHETIC_RAW_STACK';
    for (const verbose of [false, true]) {
      const output = formatCliError(error, { verbose });
      expect(output).toContain('[INTERNAL_ERROR]');
      expect(output).toContain('Suggestion:');
      expect(output).not.toContain('SYNTHETIC_RAW');
    }
    expect(formatCliError(error, { verbose: true })).toContain(
      'Raw exceptions and stacks are omitted',
    );
  });
});
