export const RECOVERY_LOCK_FILENAME: '.memphis-backup.lock';
export const RECOVERY_LOCK_MAX_BYTES: 4096;
export type RecoveryLock = {
  lockPath: string;
  release: () => void;
};
export function acquireRecoveryLock(
  backupRoot: string,
  options?: { timeoutMs?: number; pollMs?: number },
): Promise<RecoveryLock>;
