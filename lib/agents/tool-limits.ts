import { getEffectiveModelToolLimits } from "@/lib/providers/tool-limit";
import type { ProviderParams } from "@/lib/providers/types";
import { getModelParams, type ModelConfigRow } from "@/lib/stores/model-config";

export interface TurnToolLimits {
  /** Maximum number of tool definitions bound for this turn. */
  maxToolDefinitions: number;
  /** Maximum number of tools bound with full definitions; 0 binds every pinned tool. */
  bindBudget: number;
}

/**
 * Resolve the routed model's tool limits once per turn. Global config is the
 * upper bound; `params.max_tools` / `params.tool_bind_budget` may only narrow
 * it. Pass already-decrypted params to avoid decrypting twice.
 */
export function resolveTurnToolLimits(
  modelCfg: ModelConfigRow | null | undefined,
  params: ProviderParams = getModelParams(modelCfg),
): TurnToolLimits {
  const limits = getEffectiveModelToolLimits(modelCfg?.provider, params);
  return {
    maxToolDefinitions: limits.maxToolDefinitions,
    bindBudget: limits.bindBudget,
  };
}
