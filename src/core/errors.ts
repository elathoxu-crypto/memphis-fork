import { resolve } from 'node:path';

import { ERROR_SUGGESTIONS } from './errors/templates.js';

export type ErrorCode =
  | 'VALIDATION_ERROR'
  | 'PROVIDER_UNAVAILABLE'
  | 'PROVIDER_TIMEOUT'
  | 'PROVIDER_RATE_LIMIT'
  | 'OVERLOAD'
  | 'CONFIG_ERROR'
  | 'INTERNAL_ERROR'
  | 'MISSING_ENV'
  | 'MISSING_OLLAMA'
  | 'INVALID_API_KEY'
  | 'INVALID_PROVIDER'
  | 'NETWORK_ERROR'
  | 'PERMISSION_DENIED'
  | 'BRIDGE_UNAVAILABLE'
  | 'BRIDGE_LOAD_FAILURE'
  | 'TRANSIENT_ERROR';

export type AppErrorOptions = {
  statusCode?: number;
  details?: Record<string, unknown>;
  suggestion?: string;
  cause?: unknown;
};

export class AppError extends Error {
  public readonly code: ErrorCode;
  public readonly statusCode: number;
  public readonly details?: Record<string, unknown>;
  public readonly suggestion?: string;
  public readonly retriable: boolean;

  constructor(
    code: ErrorCode,
    message: string,
    statusCode = 500,
    details?: Record<string, unknown>,
    suggestion?: string,
    cause?: unknown,
    retriable = false,
  ) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = 'AppError';
    this.code = code;
    this.statusCode = statusCode;
    this.details = details;
    this.suggestion = suggestion;
    this.retriable = retriable;
  }
}

type ErrorTemplateInput = {
  message: string;
  statusCode: number;
  suggestion: string;
  details?: Record<string, unknown>;
  cause?: unknown;
};

export const errorTemplates = {
  missingEnv(
    input: {
      missingKeys?: string[];
      path?: string;
      message?: string;
      details?: Record<string, unknown>;
      cause?: unknown;
    } = {},
  ): AppError {
    const path = resolve(input.path ?? '.env');
    const keysSuffix =
      input.missingKeys && input.missingKeys.length > 0
        ? ` Missing keys: ${input.missingKeys.join(', ')}.`
        : '';
    return fromTemplate('MISSING_ENV', {
      message: input.message ?? `Missing or incomplete .env configuration at ${path}.${keysSuffix}`,
      statusCode: 500,
      suggestion: ERROR_SUGGESTIONS.missingEnv,
      details: { path, missingKeys: input.missingKeys ?? [], ...input.details },
      cause: input.cause,
    });
  },
  missingOllama(
    input: {
      commandChecked?: string;
      url?: string;
      message?: string;
      required?: boolean;
      details?: Record<string, unknown>;
      cause?: unknown;
    } = {},
  ): AppError {
    const url = input.url ?? 'http://127.0.0.1:11434';
    return fromTemplate('MISSING_OLLAMA', {
      message:
        input.message ?? `Ollama is required but was not detected or is not reachable at ${url}.`,
      statusCode: input.required ? 503 : 500,
      suggestion: ERROR_SUGGESTIONS.missingOllama,
      details: {
        commandChecked: input.commandChecked ?? 'ollama --version',
        url,
        required: input.required ?? true,
        ...input.details,
      },
      cause: input.cause,
    });
  },
  invalidApiKey(
    input: {
      provider?: string;
      status?: number;
      message?: string;
      details?: Record<string, unknown>;
      cause?: unknown;
    } = {},
  ): AppError {
    const provider = input.provider ?? 'provider';
    return fromTemplate('INVALID_API_KEY', {
      message: input.message ?? `${provider} rejected the configured API key.`,
      statusCode: 401,
      suggestion: ERROR_SUGGESTIONS.invalidApiKey,
      details: { provider, status: input.status, ...input.details },
      cause: input.cause,
    });
  },
  network(
    input: {
      target?: string;
      message?: string;
      statusCode?: number;
      details?: Record<string, unknown>;
      cause?: unknown;
    } = {},
  ): AppError {
    const target = input.target ?? 'remote service';
    return fromTemplate('NETWORK_ERROR', {
      message: input.message ?? `Network request to ${target} failed.`,
      statusCode: input.statusCode ?? 503,
      suggestion: ERROR_SUGGESTIONS.network,
      details: { target, ...input.details },
      cause: input.cause,
    });
  },
  permission(
    input: {
      path?: string;
      operation?: string;
      message?: string;
      details?: Record<string, unknown>;
      cause?: unknown;
    } = {},
  ): AppError {
    const path = input.path ?? 'unknown path';
    const operation = input.operation ?? 'access';
    return fromTemplate('PERMISSION_DENIED', {
      message: input.message ?? `Permission denied while attempting to ${operation} ${path}.`,
      statusCode: 403,
      suggestion: ERROR_SUGGESTIONS.permission,
      details: { path, operation, ...input.details },
      cause: input.cause,
    });
  },
  bridgeUnavailable(
    input: {
      component?: string;
      bridgePath?: string;
      message?: string;
      details?: Record<string, unknown>;
      cause?: unknown;
    } = {},
  ): AppError {
    const component = input.component ?? 'Rust bridge';
    return fromTemplate('BRIDGE_UNAVAILABLE', {
      message:
        input.message ??
        `${component} is not available. Set RUST_CHAIN_ENABLED=true and run: npm run build:rust`,
      statusCode: 503,
      suggestion: ERROR_SUGGESTIONS.bridgeUnavailable,
      details: { component, bridgePath: input.bridgePath, ...input.details },
      cause: input.cause,
    });
  },
  bridgeLoadFailure(
    input: {
      component?: string;
      bridgePath?: string;
      message?: string;
      details?: Record<string, unknown>;
      cause?: unknown;
    } = {},
  ): AppError {
    const component = input.component ?? 'Rust bridge';
    return fromTemplate('BRIDGE_LOAD_FAILURE', {
      message:
        input.message ??
        `${component} was found but failed to load required exports. Rebuild: npm run build:rust`,
      statusCode: 503,
      suggestion: ERROR_SUGGESTIONS.bridgeUnavailable,
      details: { component, bridgePath: input.bridgePath, ...input.details },
      cause: input.cause,
    });
  },
  transient(
    input: {
      message?: string;
      details?: Record<string, unknown>;
      cause?: unknown;
    } = {},
  ): AppError {
    return new AppError(
      'TRANSIENT_ERROR',
      input.message ?? 'Temporary failure — retry after a short delay.',
      503,
      input.details,
      'Wait a moment and retry the request.',
      input.cause,
      true,
    );
  },
} as const;

/** Only this operator-facing projection is exported to a CLI error stream. */
export type CliErrorProjection = {
  code: string;
  message: string;
  suggestion: string;
  statusCode: number;
};

const CLI_ERROR_COPY: Readonly<Record<ErrorCode, readonly [string, string]>> = {
  VALIDATION_ERROR: [
    'The request could not be validated.',
    'Run `memphis help` and check the command arguments.',
  ],
  PROVIDER_UNAVAILABLE: [
    'The provider is unavailable.',
    'Run `memphis providers health` to check availability.',
  ],
  PROVIDER_TIMEOUT: [
    'The provider request timed out.',
    'Check provider health and retry when available.',
  ],
  PROVIDER_RATE_LIMIT: [
    'The provider rate limit was reached.',
    'Check provider usage limits before retrying.',
  ],
  OVERLOAD: ['The runtime is temporarily overloaded.', 'Wait briefly before retrying.'],
  CONFIG_ERROR: [
    'The runtime configuration could not be used.',
    'Run `memphis doctor` and review the reported configuration fields.',
  ],
  INTERNAL_ERROR: [
    'The operation failed; cause not verified.',
    'Run `memphis help` or `memphis doctor`; report the error code without secrets.',
  ],
  MISSING_ENV: ['Required configuration is missing.', ERROR_SUGGESTIONS.missingEnv],
  MISSING_OLLAMA: [
    'The configured Ollama runtime is unavailable.',
    ERROR_SUGGESTIONS.missingOllama,
  ],
  INVALID_API_KEY: ['The provider rejected the credential.', ERROR_SUGGESTIONS.invalidApiKey],
  INVALID_PROVIDER: [
    'The requested provider is unsupported.',
    'Run `memphis providers list` to see configured providers.',
  ],
  NETWORK_ERROR: ['The provider network request failed.', ERROR_SUGGESTIONS.network],
  PERMISSION_DENIED: [
    'The operation was denied by policy or filesystem permissions.',
    'Check the applicable operator authorization or filesystem permissions.',
  ],
  BRIDGE_UNAVAILABLE: [
    'The configured bridge is unavailable.',
    ERROR_SUGGESTIONS.bridgeUnavailable,
  ],
  BRIDGE_LOAD_FAILURE: [
    'The configured bridge could not be loaded.',
    ERROR_SUGGESTIONS.bridgeUnavailable,
  ],
  TRANSIENT_ERROR: [
    'The operation encountered a temporary error.',
    'Wait briefly before retrying.',
  ],
};

// A handful of legacy CLI commands throw fixed, source-reviewed usage text.
// This table preserves these concrete instructions without echoing any user,
// provider, path, or argument values from the supplied error.
const CLI_STATIC_INSTRUCTIONS = [
  'Missing required --chain for chain export',
  'Write mode blocked: pass --write --confirm-write to enable mutation',
  'classify requires --state "text to classify"',
  'classify requires --question "what to decide"',
  'classify requires --criteria "key:description,key2:description2"',
  'Vault data already exists. Restore its matching .env from a verified backup or use memphis vault pepper-rotate with the existing configuration.',
  'Operator authentication failed.',
  'Usage: memphis backup verify <file>',
  'Usage: memphis backup restore <file> [--yes] [--pepper-restore <old>]',
  'Usage: memphis backup export-credentials <dir> [--archive <file>]',
  'Usage: memphis backup verify-credentials <dir>',
] as const;

// Preserve established, closed vault diagnostic codes without importing the
// vault adapter into core or reading their dynamic exception text/key fields.
const CLI_VAULT_COPY: Readonly<Record<string, string>> = {
  VAULT_STATE_MISSING: 'Vault state not found.',
  VAULT_STATE_UNREADABLE: 'Vault state cannot be read.',
  VAULT_STATE_MALFORMED: 'Vault state is malformed.',
  VAULT_STATE_UNSUPPORTED_VERSION: 'Unsupported vault state version.',
  VAULT_PEPPER_REQUIRED: 'The existing vault pepper is required.',
  VAULT_STATE_AUTH_FAILED: 'Failed to decrypt vault state.',
  VAULT_STATE_READER_UNAVAILABLE: 'Vault state reader unavailable.',
  VAULT_ENTRIES_UNREADABLE: 'Vault entries cannot be read.',
  VAULT_ENTRIES_MALFORMED: 'Vault entries are malformed.',
  VAULT_ENTRY_NOT_FOUND: 'Vault entry not found.',
  VAULT_ENTRY_INTEGRITY_FAILED: 'Vault entry integrity verification failed.',
  VAULT_ENTRY_AUTH_FAILED: 'Vault entry decryption failed.',
  VAULT_ENTRY_INVALID_TEXT: 'Vault entry is not valid UTF-8.',
  VAULT_ENTRY_READER_UNAVAILABLE: 'Vault entry reader unavailable.',
  VAULT_ALREADY_INITIALIZED: 'Vault data already exists; initialization refused.',
  VAULT_INITIALIZATION_FAILED: 'Vault initialization failed.',
};

/** Typed non-secret metadata for the existing vault re-initialization guard. */
export class CliVaultReinitRefusedError extends Error {
  constructor(readonly existingEntries: number) {
    super('Vault re-initialization refused.');
    this.name = 'CliVaultReinitRefusedError';
  }
}

function ownDataValue(value: object, key: string): unknown {
  // Avoid arbitrary getters, toString and non-Error rejection values.
  return Object.getOwnPropertyDescriptor(value, key)?.value;
}

export function projectCliError(error: unknown): CliErrorProjection {
  const fallback: CliErrorProjection = {
    code: 'INTERNAL_ERROR',
    message: CLI_ERROR_COPY.INTERNAL_ERROR[0],
    suggestion: CLI_ERROR_COPY.INTERNAL_ERROR[1],
    statusCode: 500,
  };
  try {
    if (!(error instanceof Error)) return fallback;
    if (error instanceof CliVaultReinitRefusedError) {
      const entries = ownDataValue(error, 'existingEntries');
      const count =
        typeof entries === 'number' && Number.isSafeInteger(entries) && entries > 0
          ? `${entries} encrypted entries already exist. `
          : 'Encrypted entries already exist. ';
      return {
        code: 'VAULT_REINIT_REFUSED',
        message: `vault init: refusing to re-initialize — ${count}Existing keys may become unreadable.`,
        suggestion:
          'Retain a verified backup. Use `memphis vault add <key>` to add a secret. Do not pass --force-reinit unless intentionally accepting loss of access to the existing encrypted entries.',
        statusCode: 500,
      };
    }
    const name = ownDataValue(error, 'name');
    const ownCode = ownDataValue(error, 'code');
    const vaultCode =
      name === 'VaultSecretUnavailableError' ? ownDataValue(error, 'errorCode') : ownCode;
    if (
      (name === 'VaultStateError' ||
        name === 'VaultEntryError' ||
        name === 'VaultSecretUnavailableError' ||
        name === 'VaultAlreadyInitializedError' ||
        name === 'VaultInitializationError') &&
      typeof vaultCode === 'string' &&
      Object.hasOwn(CLI_VAULT_COPY, vaultCode)
    ) {
      return {
        code: vaultCode,
        message: CLI_VAULT_COPY[vaultCode]!,
        suggestion:
          'Run `memphis doctor` and preserve existing encrypted vault data. Restore a verified matching backup if required.',
        statusCode: 500,
      };
    }
    const ownMessage = ownDataValue(error, 'message');
    const message = typeof ownMessage === 'string' ? ownMessage : '';
    const mapped =
      error instanceof AppError
        ? error
        : toAppError(
            Object.assign(new Error(message), {
              ...(typeof ownCode === 'string' ? { code: ownCode } : {}),
            }),
          );
    const mappedCode = ownDataValue(mapped, 'code');
    const mappedStatus = ownDataValue(mapped, 'statusCode');
    const code =
      typeof mappedCode === 'string' && Object.hasOwn(CLI_ERROR_COPY, mappedCode)
        ? (mappedCode as ErrorCode)
        : 'INTERNAL_ERROR';
    const statusCode =
      typeof mappedStatus === 'number' &&
      Number.isInteger(mappedStatus) &&
      mappedStatus >= 400 &&
      mappedStatus <= 599
        ? mappedStatus
        : 500;
    const staticInstruction = CLI_STATIC_INSTRUCTIONS.find(
      (instruction) => instruction === message,
    );
    // Legacy dynamic validation is recognized but deliberately reconstructed
    // without the supplied command name, option count, or input text.
    const usageInstruction = message.startsWith('Unknown command:')
      ? 'Unknown command. Run `memphis help` for the full command list.'
      : message.startsWith('classify requires at least two criteria options; got ')
        ? 'classify requires at least two criteria options'
        : message.startsWith('classify supports at most 10 options, got ')
          ? 'classify supports at most 10 options'
          : undefined;
    return {
      code,
      statusCode,
      message: staticInstruction ?? usageInstruction ?? CLI_ERROR_COPY[code][0],
      suggestion: CLI_ERROR_COPY[code][1],
    };
  } catch {
    return fallback;
  }
}

export function formatCliErrorProjection(
  projected: CliErrorProjection,
  options: { verbose?: boolean } = {},
): string {
  const lines = [`[${projected.code}] ${projected.message}`, `Suggestion: ${projected.suggestion}`];
  if (options.verbose)
    lines.push(
      'Diagnostic detail: Raw exceptions and stacks are omitted to protect sensitive information.',
    );
  return lines.join('\n');
}

export function formatCliError(error: unknown, options: { verbose?: boolean } = {}): string {
  return formatCliErrorProjection(projectCliError(error), options);
}

export function toAppError(error: unknown): AppError {
  if (error instanceof AppError) return error;

  const nodeError = getNodeError(error);
  const message = error instanceof Error ? error.message : String(error);
  const lowerMessage = message.toLowerCase();
  const mapped =
    mapNodePermissionError(nodeError, message, lowerMessage, error) ??
    mapNodeNetworkError(nodeError, message, error) ??
    mapKnownAppError(message, error);
  if (mapped) return mapped;

  const fallbackMessage = error instanceof Error ? error.message : 'Internal server error';
  return new AppError(
    'INTERNAL_ERROR',
    fallbackMessage,
    500,
    undefined,
    'Retry with --verbose for stack trace details.',
    error,
  );
}

function mapNodePermissionError(
  nodeError: NodeStyleError | undefined,
  message: string,
  lowerMessage: string,
  cause: unknown,
): AppError | undefined {
  if (
    nodeError?.code !== 'EACCES' &&
    nodeError?.code !== 'EPERM' &&
    !lowerMessage.includes('permission denied')
  )
    return undefined;
  return errorTemplates.permission({
    path: typeof nodeError?.path === 'string' ? nodeError.path : undefined,
    operation: 'access',
    message,
    details: { errno: nodeError?.code },
    cause,
  });
}

function mapNodeNetworkError(
  nodeError: NodeStyleError | undefined,
  message: string,
  cause: unknown,
): AppError | undefined {
  if (
    !nodeError?.code ||
    !['ECONNREFUSED', 'ENOTFOUND', 'ECONNRESET', 'ETIMEDOUT', 'EHOSTUNREACH'].includes(
      nodeError.code,
    )
  ) {
    return undefined;
  }
  return errorTemplates.network({
    target:
      typeof nodeError.address === 'string'
        ? `${nodeError.address}${nodeError.port ? `:${String(nodeError.port)}` : ''}`
        : undefined,
    message,
    details: { errno: nodeError.code },
    cause,
  });
}

function mapKnownAppError(message: string, cause: unknown): AppError | undefined {
  if (!(cause instanceof Error)) return undefined;
  if (/provider not configured/i.test(message))
    return new AppError('PROVIDER_UNAVAILABLE', message, 503);
  if (/invalid configuration/i.test(message)) return errorTemplates.missingEnv({ message, cause });
  if (/(http_401|http_403|unauthorized|invalid api key|api key)/i.test(message))
    return errorTemplates.invalidApiKey({ message, cause });
  if (/(fetch failed|network|socket hang up)/i.test(message))
    return errorTemplates.network({ message, cause });
  return undefined;
}

function fromTemplate(code: ErrorCode, input: ErrorTemplateInput): AppError {
  return new AppError(
    code,
    input.message,
    input.statusCode,
    input.details,
    input.suggestion,
    input.cause,
  );
}

type NodeStyleError = Error & {
  code?: string;
  path?: string;
  address?: string;
  port?: number | string;
};

function getNodeError(error: unknown): NodeStyleError | undefined {
  return error instanceof Error ? (error as NodeStyleError) : undefined;
}
