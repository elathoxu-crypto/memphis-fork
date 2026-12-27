import { AppError, type ErrorCode } from '../core/errors.js';
import { codexPublicFailure } from './openai-codex/client.js';
import { ProviderHttpError } from './request-error.js';

// Closed operator-facing projection for diagnostic traces and chat failures.
// Raw Error.message, details, nested causes, suggestions and stack are never
// copied. We keep actionable verified classifications without guessing a cause.
const descriptions: Readonly<Record<ErrorCode, string>> = {
  VALIDATION_ERROR: 'The request could not be validated.',
  PROVIDER_UNAVAILABLE: 'The provider is unavailable.',
  PROVIDER_TIMEOUT: 'The provider request timed out.',
  PROVIDER_RATE_LIMIT: 'The provider rate limit was reached.',
  OVERLOAD: 'The runtime is temporarily overloaded.',
  CONFIG_ERROR: 'The runtime configuration could not be used.',
  INTERNAL_ERROR: 'The operation failed; cause not verified.',
  MISSING_ENV: 'Required configuration is missing.',
  MISSING_OLLAMA: 'The configured Ollama runtime is unavailable.',
  INVALID_API_KEY: 'The provider rejected the credential.',
  INVALID_PROVIDER: 'The requested provider is unsupported.',
  NETWORK_ERROR: 'The provider network request failed.',
  PERMISSION_DENIED: 'The operation was denied by policy.',
  BRIDGE_UNAVAILABLE: 'The configured bridge is unavailable.',
  BRIDGE_LOAD_FAILURE: 'The configured bridge could not be loaded.',
  TRANSIENT_ERROR: 'The operation encountered a temporary error.',
};

export function projectPublicOperationError(error: unknown): { code: string; message: string } {
  const codex = codexPublicFailure(error);
  if (codex) return codex;
  if (error instanceof AppError && Object.hasOwn(descriptions, error.code)) {
    return { code: error.code, message: descriptions[error.code] };
  }
  if (
    error instanceof ProviderHttpError &&
    Number.isInteger(error.status) &&
    error.status >= 300 &&
    error.status <= 599
  ) {
    return {
      code: 'PROVIDER_HTTP_FAILURE',
      message: `The provider returned HTTP ${error.status}.`,
    };
  }
  if (error instanceof Error && error.name === 'TimeoutError') {
    return { code: 'PROVIDER_TIMEOUT', message: descriptions.PROVIDER_TIMEOUT };
  }
  if (error instanceof Error && error.name === 'AbortError') {
    return { code: 'OPERATION_ABORTED', message: 'The operation was aborted.' };
  }
  return { code: 'INTERNAL_ERROR', message: descriptions.INTERNAL_ERROR };
}
