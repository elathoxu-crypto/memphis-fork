import {
  formatCliErrorProjection,
  projectCliError,
  type CliErrorProjection,
} from '../../core/errors.js';
import { EXIT_CODES, MemphisExitError } from '../runtime/exit-codes.js';

const CRITICAL_EXIT_COPY = {
  [EXIT_CODES.ERR_HARDENING]: {
    code: 'ERR_HARDENING',
    message: 'Runtime hardening checks failed.',
    suggestion: 'Run `memphis doctor` and resolve the failed protection before restarting.',
    statusCode: 500,
  },
  [EXIT_CODES.ERR_CORRUPTION]: {
    code: 'ERR_CORRUPTION',
    message: 'Runtime integrity verification failed.',
    suggestion:
      'Preserve the existing data and use a verified recovery copy; run `memphis doctor`.',
    statusCode: 500,
  },
  [EXIT_CODES.ERR_TRUST_ROOT]: {
    code: 'ERR_TRUST_ROOT',
    message: 'The configured trust root was rejected.',
    suggestion:
      'Verify the trusted identity configuration with `memphis doctor` before restarting.',
    statusCode: 500,
  },
} as const satisfies Record<number, CliErrorProjection>;

export function resolveCliFailure(
  error: unknown,
  options: { verbose?: boolean } = {},
): { exitCode: number; output: string } {
  try {
    if (error instanceof MemphisExitError) {
      const code = Object.getOwnPropertyDescriptor(error, 'exitCode')?.value;
      if (typeof code === 'number' && Object.hasOwn(CRITICAL_EXIT_COPY, code)) {
        return {
          exitCode: code,
          output: formatCliErrorProjection(
            CRITICAL_EXIT_COPY[code as keyof typeof CRITICAL_EXIT_COPY],
            options,
          ),
        };
      }
    }
  } catch {
    /* An opaque exception cannot control process status. */
  }
  const projected = projectCliError(error);
  return {
    exitCode: projected.statusCode >= 500 ? 4 : 2,
    output: formatCliErrorProjection(projected, options),
  };
}

export function installCliGlobalErrorHandlers(): void {
  const verbose = () =>
    (process.argv?.includes('--verbose') ?? false) || process.env.LOG_LEVEL === 'debug';
  process.on('uncaughtException', (error: unknown) => {
    console.error(
      `[memphis] uncaught exception: ${resolveCliFailure(error, { verbose: verbose() }).output}`,
    );
    process.exit(EXIT_CODES.ERR_GENERAL);
  });
  process.on('unhandledRejection', (reason: unknown) => {
    console.error(
      `[memphis] unhandled rejection: ${resolveCliFailure(reason, { verbose: verbose() }).output}`,
    );
    process.exit(EXIT_CODES.ERR_GENERAL);
  });
}
