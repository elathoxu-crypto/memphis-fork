/**
 * Programmatic capability, not a CLI flag or environment setting. The default
 * archive rollback cannot restore live state while transactional cutover is
 * unavailable. A future trusted adapter must provide the relevant operation(s).
 */
export interface DeploymentRecoveryCapability {
  rollbackCapability?: 'transactional';
  createSnapshot?: unknown;
  listSnapshots?: unknown;
  rollbackSnapshot?: unknown;
}

export function deploymentMutationBlocker(
  action: 'run' | 'health' | 'rollback',
  capability: DeploymentRecoveryCapability = {},
): string | undefined {
  if (action === 'health') return;
  if (
    capability.rollbackCapability === 'transactional' &&
    typeof capability.rollbackSnapshot === 'function' &&
    (action === 'run'
      ? typeof capability.createSnapshot === 'function'
      : typeof capability.listSnapshots === 'function')
  )
    return;
  return 'Live deployment and rollback are disabled until transactional rollback is available. Build-only can also overwrite runtime artifacts; use --dry-run or a separately isolated manual build.';
}
