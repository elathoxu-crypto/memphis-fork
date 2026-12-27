import type { DatabaseSnapshotResult } from './backup-db-snapshot.mjs';
import type { StandardRecoveryManifest, RecoveryWatermark } from './recovery-format.mjs';
export function readRecoveryArchive(
  path: string,
  expected?: string,
  root?: string,
): StandardRecoveryManifest['files'];
export function sourceManifest(
  root: string,
  archiveFile: string,
  snapshot: DatabaseSnapshotResult,
  watermark: RecoveryWatermark,
  extraDir: string,
): StandardRecoveryManifest;
export function inspectRecoveryArchive(
  archive: string,
  expected: string | undefined,
  root: string,
): {
  manifest: StandardRecoveryManifest | null;
  databases: Array<{
    stagedPath: string;
    archivePath: string;
    role: 'runtime' | 'data-dir';
    bytes: number;
  }>;
  results: {
    chainsChecked: number;
    blocksChecked: number;
    databasesChecked: number;
    sqliteTablesChecked: number;
    indexesChecked: number;
    identityChecked: boolean;
    legacyTier2ReenrollmentRequired: boolean;
    watermarkCoverage: 'full-chain-digest' | 'legacy-head-only' | 'none';
  };
};
