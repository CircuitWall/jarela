import type { RunnableConfig } from "@langchain/core/runnables";
import { getThread } from "@/lib/stores/threads";
import { getAgentConfig } from "@/lib/stores/agent-configs";

export type RunPermission = "enabled" | "disabled" | "unavailable";
export type RunPermissionOverlay = Map<string, { permission: RunPermission; permission_reason: string | null }>;

export function agentIdFromConfig(config?: RunnableConfig): string | null {
  const threadId = config?.configurable?.thread_id as string | undefined;
  if (!threadId) return null;
  return getThread(threadId)?.agent_id ?? null;
}

export function agentConfigFromConfig(config?: RunnableConfig) {
  const agentId = agentIdFromConfig(config);
  return agentId ? getAgentConfig(agentId) : null;
}

/** Per-run permission overlay (`tool_permission_map`), or null when the run carries none. */
export function runPermissionOverlay(config?: RunnableConfig): RunPermissionOverlay | null {
  const runConfig = config?.configurable?.agent_run_config as { tool_permission_map?: unknown } | undefined;
  const raw = config?.configurable?.tool_permission_map ?? runConfig?.tool_permission_map;
  if (!Array.isArray(raw)) return null;
  const overlay: RunPermissionOverlay = new Map();
  for (const entry of raw as Array<{ name?: unknown; permission?: unknown; permission_reason?: unknown }>) {
    if (typeof entry.name !== "string") continue;
    if (entry.permission !== "enabled" && entry.permission !== "disabled" && entry.permission !== "unavailable") continue;
    overlay.set(entry.name, {
      permission: entry.permission,
      permission_reason: typeof entry.permission_reason === "string" ? entry.permission_reason : null,
    });
  }
  return overlay;
}
