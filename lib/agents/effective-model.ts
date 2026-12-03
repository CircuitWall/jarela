import type { AgentConfig, ModelConfig } from "@/api/types";

/**
 * The `ModelConfig` an agent runs on, shared by client and server: its enabled
 * `model_config_name`, else the enabled default. Null when no model exists.
 */
export function resolveAgentModel(
  agent: Pick<AgentConfig, "model_config_name"> | null | undefined,
  models: readonly ModelConfig[],
): ModelConfig | null {
  const enabled = models.filter(isModelEnabled);
  const defaultModel = enabled.find((m) => m.is_default) ?? enabled[0] ?? null;
  if (!agent?.model_config_name) return defaultModel;
  return enabled.find((m) => m.name === agent.model_config_name) ?? defaultModel;
}

/** Disabled configs stay stored but are skipped by runtime resolution. */
export function isModelEnabled(model: Pick<ModelConfig, "enabled">): boolean {
  return model.enabled !== false;
}

export type AgentModelStatus =
  | { state: "ok"; model: ModelConfig }
  // No explicit model and no default: every run fails with `no_model`.
  | { state: "no-model" }
  // The agent row is gone (e.g. deleted between fetches).
  | { state: "no-agent" };

/** Whether an agent has a runnable model now, surfaced before unattended runs fail. */
export function agentModelStatus(
  agent: Pick<AgentConfig, "model_config_name"> | null | undefined,
  models: readonly ModelConfig[],
): AgentModelStatus {
  if (!agent) return { state: "no-agent" };
  const effectiveModel = resolveAgentModel(agent, models);
  if (effectiveModel) return { state: "ok", model: effectiveModel };
  return { state: "no-model" };
}
