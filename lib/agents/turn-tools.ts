import {
  applyProviderToolLimitToCatalog,
  applyToolBindBudget,
  isHotLoadTool,
  markProxyOnlyTools,
  type ProviderToolLimitResult,
  type ToolCatalogEntry,
} from "@/lib/tools/runtime/catalog";
import type { TurnToolLimits } from "@/lib/agents/tool-limits";

export const SELF_CONFIG_TOOLS = [
  "list_tools", "invoke_tool", "propose_config_change", "check_proposal", "read_agent_instruction",
  "read_agent_config", "update_agent_instruction", "list_harnesses", "read_harness", "list_skills",
  "read_skill", "write_skill", "workflow_progress", "set_env_var", "restart_server",
] as const;
const SELF_CONFIG_TOOL_SET: ReadonlySet<string> = new Set(SELF_CONFIG_TOOLS);

/**
 * Basic tools every turn binds directly, ahead of relevance ranking, so a large
 * pinned or MCP toolset cannot push them behind the `invoke_tool` hop. Together
 * with the self-config and result tools this stays under the default bind budget.
 */
export const CORE_BOUND_TOOLS = [
  "memory_search", "memory_read", "memory_list", "memory_upsert", "memory_write", "memory_delete",
  "documents_search", "documents_list_sources",
  "web_fetch", "web_search",
  "file_read", "file_list", "file_glob", "file_grep",
] as const;

export const RESULT_TOOLS = ["tool_result_get", "tool_result_list", "compact_context"] as const;

// Bind only basic, self-config, and pinned tools; the rest stay one `invoke_tool` hop away.
function hotLoadToolNames(catalog: readonly ToolCatalogEntry[], permitted: readonly string[], pinned: readonly string[]): string[] {
  const byName = new Map(catalog.map((entry) => [entry.name, entry]));
  const pinnedSet = new Set(pinned);
  return permitted.filter((name) => {
    if (SELF_CONFIG_TOOL_SET.has(name) || pinnedSet.has(name)) return true;
    const entry = byName.get(name);
    return entry ? isHotLoadTool(entry) : false;
  });
}

export interface BindTurnToolsInput {
  catalog: readonly ToolCatalogEntry[];
  /** Tools the agent's permissions allow this turn. */
  requestedAllowedTools: readonly string[];
  pinned: readonly string[];
  limits: TurnToolLimits;
  recentlyUsed: readonly string[];
  /** The user's message; tools whose names or descriptions match it rank higher under the provider cap. */
  query: string;
}

/**
 * Choose the tools bound for one turn: hot-load tools, trimmed to the bind
 * budget, then capped to the provider's tool-definition limit. Permitted tools
 * that lose out stay reachable through `invoke_tool` and are marked
 * `proxy_only` or `provider_tool_limit`.
 */
export function bindTurnTools(input: BindTurnToolsInput): ProviderToolLimitResult {
  const { catalog, requestedAllowedTools, pinned, limits, recentlyUsed, query } = input;
  const baseKeep = [...SELF_CONFIG_TOOLS, ...RESULT_TOOLS];
  // A budget that can hold the core set guarantees it. A deliberately tiny budget
  // keeps the user's pinned tools ahead of the defaults, so the core set follows them.
  const coreFits = limits.bindBudget <= 0 || limits.bindBudget >= baseKeep.length + CORE_BOUND_TOOLS.length;
  const limited = applyProviderToolLimitToCatalog(
    catalog,
    applyToolBindBudget(hotLoadToolNames(catalog, requestedAllowedTools, pinned), {
      budget: limits.bindBudget,
      alwaysKeep: coreFits ? [...baseKeep, ...CORE_BOUND_TOOLS] : baseKeep,
      recentlyUsed,
      pinned: coreFits ? pinned : [...pinned, ...CORE_BOUND_TOOLS],
    }),
    limits.maxToolDefinitions,
    [...SELF_CONFIG_TOOLS, ...CORE_BOUND_TOOLS],
    { candidateQuery: query, preferredToolNames: pinned },
  );
  return {
    ...limited,
    toolPermissionMap: markProxyOnlyTools(limited.toolPermissionMap, limited.allowedToolNames, requestedAllowedTools),
  };
}
