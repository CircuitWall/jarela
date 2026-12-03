// Cross-module seam for MCP-backed watchers (feature: MCP diff watching).
//
// Watchers poll a tool on every scheduler tick with no agent turn in flight.
// This module is the single place that decides whether an MCP tool may be
// polled for an agent, and it is consumed by both sides:
//   - lib/tools/general/mcp-watcher.ts  (creation-time validation)
//   - lib/triggers/handlers/watcher.ts  (every poll)
//
// Permission model: an MCP tool is watchable only when it is explicitly
// enabled in the watcher's owning agent tool list (agent_configs.tools). The
// check reuses the exact catalog policy a normal turn applies
// (applyAgentPermissionsToCatalog) for credentials/dependencies/server state,
// so removing the tool from the agent — or a missing credential that marks the
// tool unavailable — revokes polling on the next tick. The explicit-list check
// is deliberately separate from catalog permission: a server can annotate its
// tool with a basic category (Files, Web, …), which the catalog would treat as
// a basic-default grant; MCP annotations must never mint watch permission.
//
// Watch targets repeat forever, so callers must only watch tools that are safe
// to call repeatedly. That constraint is stated in the schedule_mcp_watcher
// tool description, not enforced here (the grant is the agent toolset).

import type { StructuredToolInterface } from "@langchain/core/tools";
import { getAgentConfig, getAgentTools } from "@/lib/stores/agent-configs";
import { getMcpTools, getMcpToolMeta } from "@/lib/mcp/client";
import { applyAgentPermissionsToCatalog, getAllToolCatalogAsync, loadExternal } from "../index";
import { registeredNames } from "./registry";
import { errorMessage } from "@/lib/utils/error";

// A watch poll must not hold the scheduler tick indefinitely. This is an
// explicit race rather than the agent wall-clock wrapper: the wrapper resolves
// a timeout as a structured receipt, which the watcher would fingerprint as
// successful data and later report as a bogus diff.
const MCP_WATCH_POLL_TIMEOUT_MS = 60_000;

export interface McpWatchTarget {
  tool_name: string;
  server_name: string | null;
  tool: StructuredToolInterface;
}

export type McpWatchTargetFailureCode =
  | "agent_missing"
  | "builtin_name_collision"
  | "external_tool_collision"
  | "not_mcp_tool"
  | "tool_not_loaded"
  | "ambiguous_tool"
  | "not_permitted"
  | "unavailable"
  | "mcp_load_failed";

export type McpWatchTargetResult =
  | { ok: true; target: McpWatchTarget }
  | {
      ok: false;
      code: McpWatchTargetFailureCode;
      error: string;
      permission_reason: string | null;
    };

function fail(
  code: McpWatchTargetFailureCode,
  error: string,
  permissionReason: string | null = null,
): McpWatchTargetResult {
  return { ok: false, code, error, permission_reason: permissionReason };
}

/**
 * Resolve the live MCP tool a watcher may poll for `agentId`.
 *
 * Checks, in order: the name is not shadowed by a built-in or external tool;
 * the tool currently loads from exactly one enabled MCP server; the owning
 * agent exists and explicitly lists the tool; the catalog marks the tool
 * enabled for that agent (which also covers missing credentials/dependencies
 * and disabled servers). The returned tool is the raw adapter tool; invoke it
 * through `invokeMcpWatchTarget` so the poll timeout applies.
 */
export async function resolveMcpWatchTarget(
  agentId: string,
  toolName: string,
): Promise<McpWatchTargetResult> {
  if (registeredNames().has(toolName)) {
    return fail(
      "builtin_name_collision",
      `Tool "${toolName}" is a built-in tool name. MCP watch targets must use an MCP-only tool name.`,
    );
  }
  if (loadExternal().tools.some((tool) => tool.name === toolName)) {
    return fail(
      "external_tool_collision",
      `Tool "${toolName}" is an external drop-in tool name. Watchers do not poll external tools.`,
    );
  }

  let tools: StructuredToolInterface[];
  try {
    tools = await getMcpTools();
  } catch (err) {
    return fail("mcp_load_failed", `MCP tools are unavailable: ${errorMessage(err)}`);
  }
  const matches = tools.filter((candidate) => candidate.name === toolName);
  if (matches.length === 0) {
    return fail(
      "tool_not_loaded",
      `Tool "${toolName}" is not currently loaded from any enabled MCP server. It may be ` +
        "disabled, disconnected, renamed, or not an MCP tool. Use list_tools with " +
        "include_schema=true to see the MCP tools that are loaded.",
    );
  }
  if (matches.length > 1) {
    // Names are not server-prefixed and the catalog/meta maps are keyed by
    // name, so there is no safe way to say which server was granted. Refuse
    // rather than invoke a tool the user did not authorize.
    return fail(
      "ambiguous_tool",
      `Tool "${toolName}" is exposed by more than one enabled MCP server. Watching an ` +
        "ambiguous tool name is not supported; disable or remove one server, or expose " +
        "a unique tool name.",
    );
  }
  const tool = matches[0]!;

  const agentCfg = getAgentConfig(agentId);
  if (!agentCfg) {
    return fail("agent_missing", `Agent "${agentId}" not found`);
  }
  if (!getAgentTools(agentCfg).includes(toolName)) {
    return fail(
      "not_permitted",
      `MCP tool "${toolName}" is not callable for agent "${agentId}" (not enabled in this agent's tool list).`,
      "agent_not_allowed",
    );
  }

  const permitted = applyAgentPermissionsToCatalog(await getAllToolCatalogAsync(), agentCfg);
  const entry = permitted.find(
    (candidate) => candidate.name === toolName && candidate.source === "mcp",
  );
  if (!entry) {
    // The tool loaded but the catalog did not surface it (stale generation or
    // a name collision resolved elsewhere). Treat it as unavailable rather
    // than polling something the catalog never blessed.
    return fail(
      "not_mcp_tool",
      `Tool "${toolName}" is not an MCP tool available to agent "${agentId}".`,
    );
  }
  if (entry.permission !== "enabled") {
    const reason = entry.permission_reason ?? entry.permission;
    return fail(
      entry.permission === "unavailable" ? "unavailable" : "not_permitted",
      `MCP tool "${toolName}" is not callable for agent "${agentId}" (${reason}).`,
      entry.permission_reason ?? null,
    );
  }

  return {
    ok: true,
    target: {
      tool_name: toolName,
      server_name: getMcpToolMeta(toolName)?.server_name ?? entry.mcp_server ?? null,
      tool,
    },
  };
}

/**
 * Resolve and invoke an MCP watch target under an explicit poll timeout.
 * Throws with the resolution or timeout error so the watcher handler records
 * it on the row (last_error) and keeps polling other watchers.
 *
 * The raw adapter tool is invoked directly: the agent wall-clock wrapper
 * interprets `deadline_ms`/`async_run`/`stream` in the saved args and resolves
 * a timeout as a successful receipt, both of which corrupt fingerprinting.
 */
export async function invokeMcpWatchTarget(
  agentId: string,
  toolName: string,
  args: Record<string, unknown>,
): Promise<unknown> {
  const resolved = await resolveMcpWatchTarget(agentId, toolName);
  if (!resolved.ok) throw new Error(resolved.error);

  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(
        new Error(
          `MCP tool "${toolName}" did not respond within ${MCP_WATCH_POLL_TIMEOUT_MS / 1000}s`,
        ),
      );
    }, MCP_WATCH_POLL_TIMEOUT_MS);
    (timer as { unref?: () => void }).unref?.();
  });
  try {
    return await Promise.race([
      resolved.target.tool.invoke(args, { signal: controller.signal }),
      timeout,
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}
