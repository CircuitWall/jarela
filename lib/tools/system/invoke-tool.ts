import { tool, ToolInputParsingException } from "@langchain/core/tools";
import { toolExecutionControls } from "../support/wallclock";
import { getToolResultMaxBytes } from "../support/result-refs";
import type { RunnableConfig } from "@langchain/core/runnables";
import { z } from "zod";
import { registerLangChainPackage } from "../packages/langchain-package";
import { applyAgentPermissionsToCatalog, executeTool, getAllToolCatalogAsync, type ToolCatalogEntry } from "../index";
import { getAgentConfig, getAgentTools } from "@/lib/stores/agent-configs";
import { getThread } from "@/lib/stores/threads";
import { errorMessage } from "@/lib/utils/error";
import { runPermissionOverlay, type RunPermission } from "../support/agent-context";

export const SELF_INVOKE_MESSAGE =
  "invoke_tool cannot target itself — call the tool directly, or check list_tools for the tool you meant to invoke";

const PROXY_REACHABLE_REASONS: ReadonlySet<string> = new Set(["provider_tool_limit", "proxy_only"]);

function isProxyReachable(reason: string | null | undefined): boolean {
  return typeof reason === "string" && PROXY_REACHABLE_REASONS.has(reason);
}

interface InvocationResult {
  ok: boolean;
  tool: string;
  status: "done" | "rejected" | "error";
  result?: unknown;
  error?: string;
  error_code?: string;
  suggestions?: string[];
  permission?: RunPermission;
  permission_reason?: string | null;
}

function getThreadId(config?: RunnableConfig): string | undefined {
  const value = config?.configurable?.thread_id;
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function agentFromConfig(config?: RunnableConfig) {
  const threadId = getThreadId(config);
  if (!threadId) return null;
  const thread = getThread(threadId);
  if (!thread?.agent_id) return null;
  return getAgentConfig(thread.agent_id);
}

function toolCredentialsFromConfig(config?: RunnableConfig): Readonly<Record<string, string>> | undefined {
  const runConfig = config?.configurable?.agent_run_config as { tool_credentials?: unknown } | undefined;
  const value = config?.configurable?.tool_credentials ?? runConfig?.tool_credentials;
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter((entry): entry is [string, string] => typeof entry[1] === "string");
  return entries.length > 0 ? Object.fromEntries(entries) : undefined;
}

function reject(toolName: string, error: string, errorCode: string, entry?: ToolCatalogEntry, suggestions?: string[]): string {
  const body: InvocationResult = {
    ok: false,
    tool: toolName,
    status: "rejected",
    error,
    error_code: errorCode,
    permission: entry?.permission,
    permission_reason: entry?.permission_reason ?? null,
  };
  if (suggestions && suggestions.length > 0) body.suggestions = suggestions;
  return JSON.stringify(body);
}

const MAX_UNKNOWN_TOOL_SUGGESTIONS = 5;

function normalizeToolName(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]+/g, "");
}

function commonPrefixLength(a: string, b: string): number {
  const limit = Math.min(a.length, b.length);
  let index = 0;
  while (index < limit && a[index] === b[index]) index += 1;
  return index;
}

function suggestToolNames(requested: string, available: readonly string[]): string[] {
  const target = normalizeToolName(requested);
  if (!target) return [];
  const scored: Array<{ name: string; score: number }> = [];
  for (const name of available) {
    const normalized = normalizeToolName(name);
    if (!normalized) continue;
    let score = 0;
    if (normalized === target) {
      score = 100;
    } else if (target.includes(normalized)) {
      score = 60 + Math.round((normalized.length / target.length) * 20);
    } else if (normalized.includes(target)) {
      score = 50 + Math.round((target.length / normalized.length) * 20);
    } else {
      const prefix = commonPrefixLength(normalized, target);
      if (prefix >= 6 && prefix / Math.max(normalized.length, target.length) >= 0.6) score = 40 + prefix;
    }
    if (score > 0) scored.push({ name, score });
  }
  return scored
    .sort((a, b) => b.score - a.score || a.name.localeCompare(b.name))
    .slice(0, MAX_UNKNOWN_TOOL_SUGGESTIONS)
    .map((candidate) => candidate.name);
}

function unknownToolMessage(toolName: string, suggestions: readonly string[]): string {
  if (suggestions.length === 0) {
    return `Unknown tool: ${toolName}. Tool names are not prefixed with their MCP server name; call list_tools with include_schema=true to get the exact name.`;
  }
  const quoted = suggestions.map((name) => `"${name}"`).join(", ");
  return `Unknown tool: ${toolName}. Closest permitted matches: ${quoted}. Retry with one of these names, or call list_tools with include_schema=true for the exact name.`;
}

async function resolveTargetPermission(
  toolName: string,
  config?: RunnableConfig,
): Promise<{ ok: true; entry: ToolCatalogEntry } | { ok: false; response: string }> {
  const deny = (...args: Parameters<typeof reject>) => ({ ok: false as const, response: reject(...args) });
  if (toolName === "invoke_tool") return deny(toolName, SELF_INVOKE_MESSAGE, "recursive_invoke_tool");

  const catalog = await getAllToolCatalogAsync();
  const agentCfg = agentFromConfig(config);
  const permissionMap = applyAgentPermissionsToCatalog(catalog, agentCfg);
  const entry = permissionMap.find((toolEntry) => toolEntry.name === toolName);
  if (!entry) {
    const suggestions = suggestToolNames(
      toolName,
      permissionMap.filter((toolEntry) => toolEntry.permission === "enabled").map((toolEntry) => toolEntry.name),
    );
    return deny(toolName, unknownToolMessage(toolName, suggestions), "unknown_tool", undefined, suggestions);
  }

  const runOverlay = runPermissionOverlay(config)?.get(toolName);
  if (runOverlay && runOverlay.permission !== "enabled" && !isProxyReachable(runOverlay.permission_reason)) {
    return deny(
      toolName,
      `Tool "${toolName}" is not executable in this run (${runOverlay.permission_reason ?? runOverlay.permission})`,
      runOverlay.permission === "unavailable" ? "tool_unavailable" : "tool_not_allowed",
      { ...entry, ...runOverlay },
    );
  }

  if (entry.permission !== "enabled") {
    return deny(
      toolName,
      `Tool "${toolName}" is not enabled for this agent (${entry.permission_reason ?? entry.permission})`,
      entry.permission === "unavailable" ? "tool_unavailable" : "tool_not_allowed",
      entry,
    );
  }

  if (agentCfg && !getAgentTools(agentCfg).includes(toolName) && entry.permission_reason !== "basic_default") {
    return deny(toolName, `Tool "${toolName}" is not enabled for this agent`, "tool_not_allowed", entry);
  }

  return { ok: true, entry };
}

function resolveArgs(args: Record<string, unknown> | undefined, argsJson: string | undefined): Record<string, unknown> {
  if (args && Object.keys(args).length > 0) return args;
  const trimmed = argsJson?.trim();
  if (!trimmed) return args ?? {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    throw new Error("args_json must be a JSON object string, e.g. '{\"query\":\"hello\"}'");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("args_json must decode to a JSON object, not an array or scalar");
  }
  return parsed as Record<string, unknown>;
}

export const invokeToolTool = tool(
  async ({ name, args, args_json, deadline_ms, async_run, stream }, config?: RunnableConfig) => {
    const toolName = name.trim();
    const permission = await resolveTargetPermission(toolName, config);
    if (!permission.ok) return permission.response;

    let resolvedArgs: Record<string, unknown>;
    try {
      resolvedArgs = {
        ...(deadline_ms === undefined ? {} : { deadline_ms }),
        ...(async_run === undefined ? {} : { async_run }),
        ...(stream === undefined ? {} : { stream }),
        ...resolveArgs(args, args_json),
      };
    } catch (err) {
      return reject(toolName, errorMessage(err), "bad_args_json");
    }

    try {
      const configuredBudget = config?.configurable?.tool_result_max_bytes;
      const resultBudget = typeof configuredBudget === "number" && Number.isFinite(configuredBudget)
        ? Math.max(1, Math.min(getToolResultMaxBytes(), Math.floor(configuredBudget))) : getToolResultMaxBytes();
      const result = await executeTool(toolName, resolvedArgs, {
        thread_id: getThreadId(config),
        tool_result_max_bytes: Math.max(1, resultBudget - Buffer.byteLength(JSON.stringify({ ok: true, tool: toolName, status: "done", result: null })) + 4),
        tool_credentials: toolCredentialsFromConfig(config),
        signal_continuation: config?.configurable?.signal_continuation === true,
        tool_permission_map: Array.isArray(config?.configurable?.tool_permission_map) ? config.configurable.tool_permission_map : undefined,
        delegation_depth: typeof config?.configurable?.delegation_depth === "number" ? config.configurable.delegation_depth : undefined,
        delegation_ancestors: Array.isArray(config?.configurable?.delegation_ancestors) ? config.configurable.delegation_ancestors : undefined,
        signal: config?.signal,
      }, config);
      return JSON.stringify({ ok: true, tool: toolName, status: "done", result } satisfies InvocationResult);
    } catch (err) {
      return JSON.stringify({
        ok: false,
        tool: toolName,
        status: "error",
        error: errorMessage(err),
        error_code: err instanceof ToolInputParsingException ? "invalid_tool_arguments" : "target_tool_failed",
      } satisfies InvocationResult);
    }
  },
  {
    name: "invoke_tool",
    description:
      "Never target invoke_tool itself; call the target tool directly. Execute a permitted tool by name only after list_tools finds a tool that is permitted for this agent but was not directly loaded this turn, especially when permission_reason='proxy_only' or 'provider_tool_limit'. " +
      "Prefer args: pass the target's arguments as a structured JSON object, matching its list_tools include_schema=true schema — this is the more reliable form and works on every provider that supports nested object schemas. " +
      "Only use args_json (the same arguments JSON-encoded as a string, e.g. args_json='{\"query\":\"from:alice\"}') if your provider strips structured object schemas so args can only ever be emitted as '{}'. Send args_json='{}' when the target takes no arguments. " +
      "deadline_ms, async_run and stream control the target call; values inside args or args_json take precedence over top-level values. " +
      "Never use invoke_tool to call invoke_tool itself; call already-loaded tools directly instead of wrapping them. " +
      "This does not bypass permissions, disabled categories, unavailable MCP servers, disabled drop-in tools, or credential requirements. Call list_tools with include_schema=true when you need the target tool's argument schema.",
    schema: z.object({
      ...toolExecutionControls,
      name: z.string().min(1).refine((name) => name !== "invoke_tool", SELF_INVOKE_MESSAGE)
        .describe("Exact target tool name from list_tools; never use invoke_tool itself."),
      args: z.record(z.string(), z.unknown()).optional()
        .describe("Preferred. Target tool arguments as a structured JSON object, matching its list_tools include_schema=true schema."),
      args_json: z.string().optional()
        .describe("Fallback for providers that cannot emit a structured args object (it will be empty '{}' in that case). Same arguments as a JSON object string."),
    }),
  },
);

registerLangChainPackage({ category: "Config", tools: { execute: [invokeToolTool] } });
