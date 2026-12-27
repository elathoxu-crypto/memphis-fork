// Domain-separated authentication for recovery verification evidence.
//
// Standard archive verification sidecars are otherwise ordinary unkeyed JSON:
// anyone able to alter the storage could forge a newer verification record
// with a matching checksum to displace a genuinely verified recovery point.
// The external vault pepper is the recovery trust anchor already required to
// decrypt the protected credential package. This module derives a separate
// MAC key from it (fixed scrypt parameters, fresh random salt, domain
// separation) and binds the complete verification record.
import { Buffer } from 'node:buffer';
import { createHmac, randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';

export const RECOVERY_AUTH_ALGORITHM = 'scrypt-hmac-sha256-v1';
export const BACKUP_VERIFICATION_AUTH_DOMAIN = 'memphis-backup-verification-auth-v1';

/**
 * Canonical JSON for the MAC input: object keys sorted recursively, array
 * order preserved. Values reaching this boundary are validated JSON data.
 */
export function canonicalRecoveryJson(value) {
  if (Array.isArray(value)) return '[' + value.map(canonicalRecoveryJson).join(',') + ']';
  if (value !== null && typeof value === 'object') {
    const record = value;
    return (
      '{' +
      Object.keys(record)
        .filter((key) => record[key] !== undefined)
        .sort()
        .map((key) => JSON.stringify(key) + ':' + canonicalRecoveryJson(record[key]))
        .join(',') +
      '}'
    );
  }
  return JSON.stringify(value);
}

/**
 * Normalize exactly once before signing/writing: optional properties whose
 * value is undefined are omitted, matching JSON.stringify persistence. This
 * keeps the canonical MAC input identical to the bytes parsed back from disk.
 */
export function normalizeRecoveryRecord(value) {
  if (Array.isArray(value)) return value.map(normalizeRecoveryRecord);
  if (value !== null && typeof value === 'object') {
    const out = {};
    for (const [key, entry] of Object.entries(value)) {
      if (entry === undefined) continue;
      out[key] = normalizeRecoveryRecord(entry);
    }
    return out;
  }
  return value;
}

export function usableRecoveryPepper(pepper) {
  return typeof pepper === 'string' && pepper.trim().length >= 12;
}

function computeTag(record, pepper, domain) {
  const body = { ...record };
  const authentication = body.authentication;
  delete body.authentication;
  const authMetadata = { algorithm: authentication.algorithm, salt: authentication.salt };
  const salt = Buffer.concat([
    Buffer.from(domain + '\0', 'utf8'),
    Buffer.from(authMetadata.salt, 'hex'),
  ]);
  const key = scryptSync(pepper, salt, 32, { N: 16384, r: 8, p: 1, maxmem: 32 * 1024 * 1024 });
  try {
    return createHmac('sha256', key)
      .update(domain + '\0', 'utf8')
      .update(canonicalRecoveryJson({ ...body, authentication: authMetadata }), 'utf8')
      .digest();
  } finally {
    key.fill(0);
  }
}

export function hasRecoveryAuthentication(record) {
  return Boolean(record && typeof record === 'object' && Object.hasOwn(record, 'authentication'));
}

/** Attach a fresh authentication field to a record that is about to be published. */
export function authenticateVerificationRecord(record, pepper) {
  if (!usableRecoveryPepper(pepper)) {
    throw new Error('External recovery pepper is required to authenticate verification evidence');
  }
  if (!record || typeof record !== 'object' || Array.isArray(record)) {
    throw new Error('Invalid verification record');
  }
  const body = normalizeRecoveryRecord(record);
  delete body.authentication;
  const authentication = {
    algorithm: RECOVERY_AUTH_ALGORITHM,
    salt: randomBytes(32).toString('hex'),
    tag: '0'.repeat(64),
  };
  const candidate = { ...body, authentication };
  const tag = computeTag(candidate, pepper.trim(), BACKUP_VERIFICATION_AUTH_DOMAIN);
  try {
    return { ...body, authentication: { ...authentication, tag: tag.toString('hex') } };
  } finally {
    tag.fill(0);
  }
}

/** Constant-time MAC verification. Malformed or missing auth always fails. */
export function verifyVerificationRecordAuthentication(record, pepper) {
  if (!record || typeof record !== 'object' || Array.isArray(record)) return false;
  const authentication = record.authentication;
  if (
    !authentication ||
    typeof authentication !== 'object' ||
    Array.isArray(authentication) ||
    Object.keys(authentication).length !== 3 ||
    authentication.algorithm !== RECOVERY_AUTH_ALGORITHM ||
    typeof authentication.salt !== 'string' ||
    !/^[a-f0-9]{64}$/.test(authentication.salt) ||
    typeof authentication.tag !== 'string' ||
    !/^[a-f0-9]{64}$/.test(authentication.tag)
  ) {
    return false;
  }
  if (!usableRecoveryPepper(pepper)) return false;
  try {
    const expected = computeTag(record, pepper.trim(), BACKUP_VERIFICATION_AUTH_DOMAIN);
    const actual = Buffer.from(authentication.tag, 'hex');
    try {
      return actual.length === expected.length && timingSafeEqual(expected, actual);
    } finally {
      expected.fill(0);
      actual.fill(0);
    }
  } catch {
    return false;
  }
}
