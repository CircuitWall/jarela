import type { BridgeRoute } from "@/api/types";
import { bridgeRouteToResponse } from "@/lib/api/serializers";
import { bridgeBatchCapTokens, type BridgeBatchModel } from "@/lib/bridges/batch-policy";
import { getAgentConfig } from "@/lib/stores/agent-configs";
import type { BridgeRouteRow } from "@/lib/stores/bridges";
import { getModelParams, resolveRunnableModelConfig } from "@/lib/stores/model-config";

/** The route agent's runnable model, or null when the agent/model cannot be resolved. */
function routeBatchModel(agentId: string): BridgeBatchModel | null {
  const agent = getAgentConfig(agentId);
  if (!agent) return null;
  const cfg = resolveRunnableModelConfig(agent.model_config_name);
  if (!cfg) return null;
  return { provider: cfg.provider, model_id: cfg.model_id, params: getModelParams(cfg) };
}

/**
 * Route response plus the derived per-sender-batch token cap (ADR-0151).
 * The cap follows the agent's effective model; it is never stored.
 */
export function serializeBridgeRoute(row: BridgeRouteRow): BridgeRoute {
  return {
    ...bridgeRouteToResponse(row),
    batch_cap_tokens: bridgeBatchCapTokens(routeBatchModel(row.agent_id)),
  };
}
