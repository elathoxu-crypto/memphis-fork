export const PUBLICATION_PENDING_SUFFIX: '.publication-pending';
export function backupClass(file: string): string | null;
export function selectProtectedBackupFiles(
  archives: readonly { file: string; path: string; timestamp: string }[],
  options?: { pepper?: string },
): { protectedFiles: Set<string>; reasons: Record<string, string> };

/** One plan per recovery lock. Call canRemove immediately before unlinking. */
export function planBackupRetention(
  archives: readonly { file: string; path: string }[],
  options?: { pepper?: string },
): {
  protectedFiles: Set<string>;
  canRemove: (file: string) => boolean;
  canRemoveSidecar: (file: string, path: string) => boolean;
};
