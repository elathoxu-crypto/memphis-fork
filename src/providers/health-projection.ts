import { ProviderHttpError } from './request-error.js';
import { AppError } from '../core/errors.js';
import type { ProviderHealth, ProviderHealthErrorCode, ProviderName } from '../core/types.js';

// Closed vocabulary for status routes, CLI and model-visible health output.
// Never derive a message, string length, digest or stack from an exception.
const descriptions: Readonly<Record<ProviderHealthErrorCode, string>> = {
  PROVIDER_NOT_CONFIGURED: 'provider is not configured',
  PROVIDER_UNAVAILABLE: 'provider unavailable',
  PROVIDER_TIMEOUT: 'provider health check timed out',
  PROVIDER_CHECK_ABORTED: 'provider health check was aborted',
  PROVIDER_NETWORK_UNAVAILABLE: 'provider network unavailable',
  PROVIDER_AUTH_REJECTED: 'provider authentication rejected',
  PROVIDER_RATE_LIMIT: 'provider rate limited',
  PROVIDER_HTTP_FAILURE: 'provider returned an unsuccessful HTTP response',
  PROVIDER_HEALTH_FAILED: 'provider health check failed; cause not verified',
  PROVIDER_CREDENTIAL_MISSING: 'no credential configured',
  PROVIDER_CREDENTIAL_PLACEHOLDER:
    'credential is a known placeholder value and will be rejected by the provider',
  PROVIDER_CREDENTIAL_STATUS_UNAVAILABLE: 'provider credential status unavailable',
};

type HealthFailure = Required<Pick<ProviderHealth, 'error' | 'errorCode'>> &
  Pick<ProviderHealth, 'httpStatus'>;

function observedHttpStatus(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isInteger(value) && value >= 300 && value <= 599
    ? value
    : undefined;
}

export function providerHealthFailure(code: ProviderHealthErrorCode): HealthFailure {
  return { errorCode: code, error: descriptions[code] };
}

export function providerHealthHttpFailure(value: unknown): HealthFailure {
  const httpStatus = observedHttpStatus(value);
  if (httpStatus === undefined) return providerHealthFailure('PROVIDER_HEALTH_FAILED');
  const code =
    httpStatus === 401 || httpStatus === 403
      ? 'PROVIDER_AUTH_REJECTED'
      : httpStatus === 429
        ? 'PROVIDER_RATE_LIMIT'
        : 'PROVIDER_HTTP_FAILURE';
  return { ...providerHealthFailure(code), httpStatus };
}

export function providerHealthErrorFailure(error: unknown): HealthFailure {
  if (error instanceof ProviderHttpError) return providerHealthHttpFailure(error.status);
  if (error instanceof AppError) {
    switch (error.code) {
      case 'PROVIDER_TIMEOUT':
        return providerHealthFailure('PROVIDER_TIMEOUT');
      case 'PROVIDER_RATE_LIMIT':
        return providerHealthFailure('PROVIDER_RATE_LIMIT');
      case 'INVALID_API_KEY':
        return providerHealthFailure('PROVIDER_AUTH_REJECTED');
      case 'NETWORK_ERROR':
        return providerHealthFailure('PROVIDER_NETWORK_UNAVAILABLE');
      case 'PROVIDER_UNAVAILABLE':
        return providerHealthFailure('PROVIDER_UNAVAILABLE');
      case 'MISSING_ENV':
        return providerHealthFailure('PROVIDER_NOT_CONFIGURED');
    }
  }
  if (error instanceof Error && error.name === 'TimeoutError')
    return providerHealthFailure('PROVIDER_TIMEOUT');
  if (error instanceof Error && error.name === 'AbortError')
    return providerHealthFailure('PROVIDER_CHECK_ABORTED');
  return providerHealthFailure('PROVIDER_HEALTH_FAILED');
}

/**
 * Project a fulfilled provider result onto the public DTO rather than spreading
 * arbitrary fields from an adapter. Provider identity comes from registration;
 * all textual reasons are re-created from the closed vocabulary.
 */
export function projectProviderHealth(name: ProviderName, value: unknown): ProviderHealth {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return { name, ok: false, ...providerHealthFailure('PROVIDER_HEALTH_FAILED') };
  }
  const result = value as Record<string, unknown>;
  const ok = result.ok === true;
  const latencyMs =
    typeof result.latencyMs === 'number' &&
    Number.isFinite(result.latencyMs) &&
    result.latencyMs >= 0
      ? result.latencyMs
      : undefined;
  const base = { name, ok, ...(latencyMs === undefined ? {} : { latencyMs }) };
  if (ok) return base;
  const httpStatus = observedHttpStatus(result.httpStatus);
  if (httpStatus !== undefined) return { ...base, ...providerHealthHttpFailure(httpStatus) };
  if (typeof result.errorCode === 'string' && Object.hasOwn(descriptions, result.errorCode)) {
    return { ...base, ...providerHealthFailure(result.errorCode as ProviderHealthErrorCode) };
  }
  // Old shared/decentralized clients exposed exact HTTP_NNN status strings.
  // Parse only this closed status shape; never pass the supplied string through.
  const legacyHttp =
    typeof result.error === 'string' ? /^HTTP_([3-5]\d{2})$/.exec(result.error) : null;
  if (legacyHttp) return { ...base, ...providerHealthHttpFailure(Number(legacyHttp[1])) };
  if (result.error === 'provider unavailable' || result.error === undefined) {
    return { ...base, ...providerHealthFailure('PROVIDER_UNAVAILABLE') };
  }
  return { ...base, ...providerHealthFailure('PROVIDER_HEALTH_FAILED') };
}
