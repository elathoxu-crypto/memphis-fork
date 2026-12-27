export const RECOVERY_AUTH_ALGORITHM: 'scrypt-hmac-sha256-v1';
export const BACKUP_VERIFICATION_AUTH_DOMAIN: 'memphis-backup-verification-auth-v1';
export type RecoveryAuthentication = {
  algorithm: 'scrypt-hmac-sha256-v1';
  salt: string;
  tag: string;
};
export function canonicalRecoveryJson(value: unknown): string;
export function normalizeRecoveryRecord(value: unknown): unknown;
export function usableRecoveryPepper(pepper: unknown): pepper is string;
export function hasRecoveryAuthentication(record: unknown): boolean;
export function authenticateVerificationRecord<T extends Record<string, unknown>>(
  record: T,
  pepper: string,
): T & { authentication: RecoveryAuthentication };
export function verifyVerificationRecordAuthentication(record: unknown, pepper: string): boolean;
