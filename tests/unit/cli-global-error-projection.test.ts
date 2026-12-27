import { spawnSync } from 'node:child_process';
import { rmSync } from 'node:fs';
import { resolve } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  AppError,
  CliVaultReinitRefusedError,
  formatCliError,
  projectCliError,
} from '../../src/core/errors.js';
import { resolveCliFailure } from '../../src/infra/cli/error-boundary.js';
import { EXIT_CODES, MemphisExitError } from '../../src/infra/runtime/exit-codes.js';
import { createIsolatedTestRuntime } from '../helpers/isolated-runtime.js';

const sentinel = 'SYNTHETIC_CLI_GLOBAL_SECRET_NOT_FOR_OUTPUT';
const nested = 'SYNTHETIC_CLI_GLOBAL_CAUSE_NOT_FOR_OUTPUT';
const repo = resolve(import.meta.dirname, '../..');
const cli = resolve(repo, 'src/infra/cli/index.ts');
const boundary = resolve(repo, 'src/infra/cli/error-boundary.ts');
const errors = resolve(repo, 'src/core/errors.ts');
const exits = resolve(repo, 'src/infra/runtime/exit-codes.ts');
const roots: string[] = [];

function child(args: string[], level?: string) {
  const { root, env } = createIsolatedTestRuntime(process.env, repo);
  roots.push(root);
  // Avoid inherited boot options, proxy, or host SDK authentication state.
  delete env.NODE_OPTIONS;
  delete env.NODE_PATH;
  delete env.CODEX_HOME;
  if (level) env.LOG_LEVEL = level;
  const result = spawnSync(process.execPath, ['--import', 'tsx', ...args], {
    cwd: repo,
    env,
    encoding: 'utf8',
    timeout: 15_000,
  });
  if (result.error) throw result.error;
  return result;
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function expectNoRaw(value: string) {
  expect(value).not.toContain(sentinel);
  expect(value).not.toContain(nested);
  expect(value).not.toContain('SYNTHETIC_STACK_NOT_FOR_OUTPUT');
  expect(value).not.toContain('SYNTHETIC_SUGGESTION_NOT_FOR_OUTPUT');
}

describe('CLI public exception boundary', () => {
  it('keeps AppError code/status but ignores all untrusted message, details, suggestions and stack', () => {
    const error = new AppError(
      'PROVIDER_TIMEOUT',
      sentinel,
      504,
      { nested },
      'SYNTHETIC_SUGGESTION_NOT_FOR_OUTPUT',
      new Error(nested),
    );
    error.stack = 'SYNTHETIC_STACK_NOT_FOR_OUTPUT';
    const diagnosis = projectCliError(error);
    expect(diagnosis).toMatchObject({ code: 'PROVIDER_TIMEOUT', statusCode: 504 });
    expectNoRaw(formatCliError(error, { verbose: true }));
    expect(resolveCliFailure(error).exitCode).toBe(4);
    expect(resolveCliFailure(new AppError('VALIDATION_ERROR', sentinel, 400)).exitCode).toBe(2);
    expect(resolveCliFailure(new AppError('INVALID_API_KEY', sentinel, 401)).exitCode).toBe(2);
  });

  it('does not execute user-controlled string conversion or error getters', () => {
    const asString = viNever();
    const opaque = { toString: asString };
    expect(projectCliError(opaque).code).toBe('INTERNAL_ERROR');
    expect(asString).not.toHaveBeenCalled();
    const getter = viNever();
    const error = new Error('safe');
    Object.defineProperty(error, 'message', { get: getter });
    expect(projectCliError(error).code).toBe('INTERNAL_ERROR');
    expect(getter).not.toHaveBeenCalled();
  });

  it('keeps critical runtime exit codes and safe vault refusal diagnostics', () => {
    for (const code of [
      EXIT_CODES.ERR_HARDENING,
      EXIT_CODES.ERR_CORRUPTION,
      EXIT_CODES.ERR_TRUST_ROOT,
    ]) {
      const failure = resolveCliFailure(new MemphisExitError(code, sentinel, new Error(nested)), {
        verbose: true,
      });
      expect(failure.exitCode).toBe(code);
      expect(failure.output).toContain('Suggestion:');
      expectNoRaw(failure.output);
    }
    const refused = resolveCliFailure(new CliVaultReinitRefusedError(1));
    expect(refused.exitCode).toBe(4);
    expect(refused.output).toContain('1 encrypted entries');
    expect(refused.output).toContain('--force-reinit');
  });

  it.each(['uncaught', 'rejection'])(
    'actual imported CLI global %s handler omits nested data even in debug mode',
    (kind) => {
      const code = `import {AppError} from ${JSON.stringify(errors)};import ${JSON.stringify(cli)};const error=new AppError('PROVIDER_TIMEOUT',${JSON.stringify(sentinel)},504,{nested:${JSON.stringify(nested)}},'SYNTHETIC_SUGGESTION_NOT_FOR_OUTPUT',new Error(${JSON.stringify(nested)}));error.stack='SYNTHETIC_STACK_NOT_FOR_OUTPUT';${kind === 'uncaught' ? 'setImmediate(()=>{throw error;});' : 'Promise.reject(error);'}`;
      const result = child(['--input-type=module', '-e', code], 'debug');
      expect(result.status, result.stderr).toBe(1);
      expect(result.stderr).toContain('[PROVIDER_TIMEOUT]');
      expect(result.stderr).toContain('Diagnostic detail: Raw exceptions and stacks are omitted');
      expectNoRaw(result.stderr + result.stdout);
    },
  );

  it('uses the production terminal catch reporter for special exit codes in a subprocess', () => {
    const code = `import {resolveCliFailure} from ${JSON.stringify(boundary)};import {MemphisExitError,EXIT_CODES} from ${JSON.stringify(exits)};const failure=resolveCliFailure(new MemphisExitError(EXIT_CODES.ERR_CORRUPTION,${JSON.stringify(sentinel)},new Error(${JSON.stringify(nested)})),{verbose:true});console.error(failure.output);process.exit(failure.exitCode);`;
    const result = child(['--input-type=module', '-e', code]);
    expect(result.status, result.stderr).toBe(102);
    expect(result.stderr).toContain('[ERR_CORRUPTION]');
    expectNoRaw(result.stdout + result.stderr);
  });

  it('actual CLI entrypoint keeps help and reports unknown commands without echoing their value', () => {
    const help = child([cli, '--help']);
    expect(help.status, help.stderr).toBe(0);
    expect(help.stdout).toMatch(/memphis/i);
    const unknown = child([cli, sentinel, '--verbose']);
    expect(unknown.status, unknown.stderr).toBe(4);
    expect(unknown.stderr).toContain('Unknown command. Run `memphis help`');
    expectNoRaw(unknown.stdout + unknown.stderr);
  });
});

function viNever() {
  return vi.fn(() => {
    throw new Error(sentinel);
  });
}
