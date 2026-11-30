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
 * Resolve the routed model's tool limits once per turn.
 *
 * The provider-side resolver is the single limit rule: the global config is the
 * upper bound and a model config may only narrow it through `params.max_tools`
 * and `params.tool_bind_budget`. Callers that already decrypted the model
 * params must pass them in so this does not decrypt them a second time.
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
