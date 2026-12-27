/**
 * Verification, manifest and recovery-set sidecars written next to backup
 * archives. Retention reads these sidecars so it can never delete the last
 * verified complete recovery set (S4.7).
 */
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';

import {
  parseRecoverySetManifest,
  parseStandardRecoveryManifest,
  RECOVERY_SET_FORMAT,
  type RecoverySetManifest,
  type StandardRecoveryManifest,
} from './recovery-format.js';
import {
  authenticateVerificationRecord,
  normalizeRecoveryRecord,
  usableRecoveryPepper,
  type RecoveryAuthentication,
} from '../../../scripts/recovery-auth.mjs';
import { writePrivateAtomicFile } from '../config/private-atomic-file.js';

export const MANIFEST_SIDECAR_SUFFIX = '.manifest.json';
export const VERIFICATION_SIDECAR_SUFFIX = '.verification.json';
export const VERIFICATION_FAILURE_SIDECAR_SUFFIX = '.verification-failure.json';
export const RECOVERY_SET_SIDECAR_SUFFIX = '.recovery-set.json';

export function manifestSidecarPath(archivePath: string): string {
  return `${archivePath}${MANIFEST_SIDECAR_SUFFIX}`;
}

export function verificationSidecarPath(archivePath: string): string {
  return `${archivePath}${VERIFICATION_SIDECAR_SUFFIX}`;
}

export function verificationFailureSidecarPath(archivePath: string): string {
  return `${archivePath}${VERIFICATION_FAILURE_SIDECAR_SUFFIX}`;
}

export function recoverySetSidecarPath(archivePath: string): string {
  return `${archivePath}${RECOVERY_SET_SIDECAR_SUFFIX}`;
}

function writePrivateJson(path: string, value: unknown): void {
  writePrivateAtomicFile(path, `${JSON.stringify(value, null, 2)}\n`);
}

export function writeManifestSidecar(
  archivePath: string,
  manifest: StandardRecoveryManifest,
): void {
  writePrivateJson(manifestSidecarPath(archivePath), manifest);
}

export function readManifestSidecar(archivePath: string): StandardRecoveryManifest | null {
  const path = manifestSidecarPath(archivePath);
  if (!existsSync(path)) return null;
  try {
    return parseStandardRecoveryManifest(readFileSync(path, 'utf8'));
  } catch {
    return null;
  }
}

export interface BackupVerificationSidecar {
  schemaVersion: 1;
  kind: 'backup-verification';
  archive: string;
  archiveSha256: string;
  verifiedAt: string;
  ok: boolean;
  format: string | null;
  manifestVerified: boolean;
  isolated: true;
  networkEgress: 'disabled';
  counts: {
    chainsChecked: number;
    blocksChecked: number;
    databasesChecked: number;
    indexesChecked: number;
  };
  identityChecked: boolean;
  credentialRecovery: 'verified' | 'not-included' | 'not-verified';
  legacyTier2ReenrollmentRequired?: boolean;
  /** Keyed evidence over this complete record (external vault pepper). */
  authentication?: RecoveryAuthentication;
  credentialPackage?: {
    packageId: string;
    manifestSha256: string;
    entriesDecrypted: number;
  } | null;
  watermark?: unknown;
  watermarkCoverage?: 'full-chain-digest' | 'legacy-head-only' | 'none';
  error?: string;
}

function sealedEvidenceRecord(
  value: BackupVerificationSidecar,
  options: { pepper?: string },
): BackupVerificationSidecar {
  const normalized = normalizeRecoveryRecord(
    value as unknown as Record<string, unknown>,
  ) as unknown as BackupVerificationSidecar;
  return usableRecoveryPepper(options.pepper)
    ? (authenticateVerificationRecord(
        normalized as unknown as Record<string, unknown>,
        options.pepper,
      ) as unknown as BackupVerificationSidecar)
    : normalized;
}

export function writeVerificationSidecar(
  archivePath: string,
  value: BackupVerificationSidecar,
  options: { pepper?: string } = {},
): BackupVerificationSidecar {
  const record = sealedEvidenceRecord(value, options);
  writePrivateJson(verificationSidecarPath(archivePath), record);
  return record;
}

/** Failure evidence is stored separately so last verified good evidence survives. */
export function writeVerificationFailureSidecar(
  archivePath: string,
  value: BackupVerificationSidecar,
  options: { pepper?: string } = {},
): BackupVerificationSidecar {
  const record = sealedEvidenceRecord(value, options);
  writePrivateJson(verificationFailureSidecarPath(archivePath), record);
  return record;
}

export function readVerificationSidecar(archivePath: string): BackupVerificationSidecar | null {
  const path = verificationSidecarPath(archivePath);
  if (!existsSync(path)) return null;
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as Partial<BackupVerificationSidecar>;
    if (parsed?.schemaVersion !== 1 || parsed.kind !== 'backup-verification') return null;
    return parsed as BackupVerificationSidecar;
  } catch {
    return null;
  }
}

export function writeRecoverySetSidecar(archivePath: string, value: RecoverySetManifest): void {
  writePrivateJson(recoverySetSidecarPath(archivePath), value);
}

export function readRecoverySetSidecar(archivePath: string): RecoverySetManifest | null {
  const path = recoverySetSidecarPath(archivePath);
  if (!existsSync(path)) return null;
  try {
    return parseRecoverySetManifest(readFileSync(path, 'utf8'));
  } catch {
    return null;
  }
}

export function buildRecoverySetManifest(input: {
  archivePath: string;
  archiveSha256?: string;
  credentialPackageDir?: string;
  credentialManifest?: {
    packageId: string;
    manifestSha256: string;
    entriesDecrypted: number;
  } | null;
  verifiedAt?: string;
  legacyTier2ReenrollmentRequired?: boolean;
}): RecoverySetManifest {
  return {
    schemaVersion: 1,
    format: RECOVERY_SET_FORMAT,
    complete: Boolean(input.credentialManifest) && !input.legacyTier2ReenrollmentRequired,
    createdAt: input.verifiedAt ?? new Date().toISOString(),
    standardArchive: {
      file: input.archivePath.split('/').pop() ?? input.archivePath,
      sha256:
        input.archiveSha256 ??
        createHash('sha256').update(readFileSync(input.archivePath)).digest('hex'),
    },
    credentialPackage: input.credentialManifest
      ? {
          dir: input.credentialPackageDir,
          packageId: input.credentialManifest.packageId,
          manifestSha256: input.credentialManifest.manifestSha256,
        }
      : null,
    verification: {
      drillOk: true,
      credentialOk: Boolean(input.credentialManifest),
      verifiedAt: input.verifiedAt ?? new Date().toISOString(),
    },
  };
}

export { backupClass, selectProtectedBackupFiles } from '../../../scripts/recovery-retention.mjs';

export function fileSizeOrZero(path: string): number {
  try {
    return statSync(path).size;
  } catch {
    return 0;
  }
}
