import type { MemphisFeatureFlag } from '../infra/features/flags.js';

export type ToolTier = 0 | 1 | 2 | 3;
export type ToolCapability = 'read' | 'write' | 'network' | 'execute';

export interface ToolCliFlag {
  readonly name: string;
  readonly alias?: string;
  readonly description: string;
  readonly takesValue?: boolean;
  readonly required?: boolean;
}

export interface ToolDeprecation {
  /** Version or ISO date when the deprecation started. */
  readonly since: string;
  /** Replacement tool name, when one exists in the manifest. */
  readonly replacement?: string;
  /** Why the tool is deprecated and what callers should do instead. */
  readonly reason: string;
}

export interface ToolMeta {
  name: string;
  tier: ToolTier;
  capabilities: ToolCapability[];
  description: string;
  featureFlag?: MemphisFeatureFlag;
  inputSchema?: import('zod').z.ZodTypeAny;
  /**
   * Optional closed output schema. Tools without one keep the manifest v1
   * open-object output baseline documented in tool-manifest.ts.
   */
  outputSchema?: import('zod').z.ZodTypeAny;
  deprecation?: ToolDeprecation;
  helpText?: string;
  cliFlags?: readonly ToolCliFlag[];
}
