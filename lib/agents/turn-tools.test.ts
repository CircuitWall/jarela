import { describe, expect, it } from "vitest";
import type { ToolCatalogEntry } from "@/lib/tools/runtime/catalog";
import { CORE_BOUND_TOOLS, RESULT_TOOLS, SELF_CONFIG_TOOLS, bindTurnTools } from "./turn-tools";

function entry(name: string, category: string, source: "builtin" | "mcp", description = ""): ToolCatalogEntry {
  return {
    name, description, source, category: category as ToolCatalogEntry["category"], capability: "read",
    group: null as unknown as ToolCatalogEntry["group"], mcp_server: source === "mcp" ? "data-hub" : null,
    credentials_required: [], dependencies: [], status: "enabled", status_reason: null,
    permission: "enabled", permission_reason: "agent_allowed",
  };
}

// An agent that pins every tool its MCP servers expose, with descriptions that match the user's message.
function pinnedMcpTools(count: number): ToolCatalogEntry[] {
  return Array.from({ length: count }, (_, i) =>
    entry(`dataset_query_${i}`, "Config", "mcp", "Query the ml platform data science team datasets"));
}

const SELF = SELF_CONFIG_TOOLS.map((name) => entry(name, "Config", "builtin"));
const CATEGORY_BY_PREFIX: Record<string, string> = { memory: "Memory", documents: "Documents", web: "Web", file: "Files" };
const BASICS = CORE_BOUND_TOOLS.map((name) =>
  entry(name, CATEGORY_BY_PREFIX[name.split("_")[0]] ?? "Config", "builtin", `Basic tool ${name}`));
const QUERY = "JO team member ML Platform Data Science Tink";
const LIMITS = { maxToolDefinitions: 128, bindBudget: 512 };

function bind(overrides: { extra?: ToolCatalogEntry[]; limits?: typeof LIMITS; permitted?: (all: string[]) => string[] } = {}) {
  const mcp = overrides.extra ?? pinnedMcpTools(300);
  const catalog = [...SELF, ...BASICS, ...mcp];
  const all = catalog.map((e) => e.name);
  return bindTurnTools({
    catalog,
    requestedAllowedTools: overrides.permitted ? overrides.permitted(all) : all,
    pinned: mcp.map((e) => e.name),
    limits: overrides.limits ?? LIMITS,
    recentlyUsed: [],
    query: QUERY,
  });
}

describe("bindTurnTools under the provider cap", () => {
  it("keeps the core tools bound when many pinned tools match the message better", () => {
    const result = bind();
    const bound = new Set(result.allowedToolNames);
    for (const name of CORE_BOUND_TOOLS) expect(bound.has(name), name).toBe(true);
    expect(CORE_BOUND_TOOLS).toContain("memory_search");
    expect(CORE_BOUND_TOOLS).toContain("documents_search");
  });

  it("always binds the self-config and proxy tools", () => {
    const bound = new Set(bind().allowedToolNames);
    expect(bound.has("invoke_tool")).toBe(true);
    expect(bound.has("list_tools")).toBe(true);
  });

  it("never exceeds the provider cap", () => {
    const result = bind();
    expect(result.allowedToolNames.length).toBeLessThanOrEqual(LIMITS.maxToolDefinitions);
    expect(result.omittedToolNames.length).toBeGreaterThan(0);
  });

  it("marks displaced tools as reachable through the proxy, not denied", () => {
    const map = bind().toolPermissionMap;
    const displaced = map.find((e) => e.name.startsWith("dataset_query_") && e.permission === "disabled");
    expect(displaced?.permission_reason).toMatch(/^(provider_tool_limit|proxy_only)$/);
  });

  it("does not bind a core tool the agent is not permitted to use", () => {
    const result = bind({ permitted: (all) => all.filter((n) => n !== "memory_search") });
    expect(result.allowedToolNames).not.toContain("memory_search");
  });

  it("prefers self-config over core tools when the cap is tiny", () => {
    const result = bind({ limits: { maxToolDefinitions: SELF_CONFIG_TOOLS.length, bindBudget: 512 } });
    for (const name of SELF_CONFIG_TOOLS) expect(result.allowedToolNames).toContain(name);
  });
});

describe("bindTurnTools under the bind budget", () => {
  const extraPinned = [entry("custom_pinned_tool", "Config", "builtin", "A tool the user pinned")];

  function bindWithBudget(bindBudget: number) {
    const results = RESULT_TOOLS.map((name) => entry(name, "Config", "builtin"));
    const catalog = [...SELF, ...results, ...BASICS, ...extraPinned, ...pinnedMcpTools(40)];
    const all = catalog.map((e) => e.name);
    return bindTurnTools({
      catalog, requestedAllowedTools: all, pinned: ["custom_pinned_tool"],
      limits: { maxToolDefinitions: 512, bindBudget }, recentlyUsed: [], query: "hello",
    });
  }

  it("binds the whole core set when the budget can hold it", () => {
    const bound = new Set(bindWithBudget(40).allowedToolNames);
    for (const name of CORE_BOUND_TOOLS) expect(bound.has(name), name).toBe(true);
    expect(bound.has("custom_pinned_tool")).toBe(true);
  });

  it("keeps the user's pinned tools ahead of the core set when the budget is deliberately tiny", () => {
    const result = bindWithBudget(20);
    expect(result.allowedToolNames.length).toBeLessThanOrEqual(20);
    expect(result.allowedToolNames).toContain("custom_pinned_tool");
    expect(result.allowedToolNames).toContain("invoke_tool");
    expect(result.allowedToolNames).toContain("compact_context");
  });

  it("leaves a zero budget unlimited", () => {
    const bound = new Set(bindWithBudget(0).allowedToolNames);
    for (const name of CORE_BOUND_TOOLS) expect(bound.has(name), name).toBe(true);
  });
});

describe("bindTurnTools follows the model's tool limit", () => {
  const coreAndSelf = SELF_CONFIG_TOOLS.length + CORE_BOUND_TOOLS.length;

  it.each([64, 128, 256, 512])("binds up to %i tools and no more", (maxToolDefinitions) => {
    const result = bind({ limits: { maxToolDefinitions, bindBudget: 512 } });
    const totalTools = SELF_CONFIG_TOOLS.length + CORE_BOUND_TOOLS.length + 300;
    expect(result.allowedToolNames.length).toBe(Math.min(maxToolDefinitions, totalTools));
  });

  it.each([coreAndSelf, 64, 128, 256])("keeps every core tool at a limit of %i", (maxToolDefinitions) => {
    const bound = new Set(bind({ limits: { maxToolDefinitions, bindBudget: 512 } }).allowedToolNames);
    for (const name of CORE_BOUND_TOOLS) expect(bound.has(name), name).toBe(true);
  });

  it("fills a larger limit with more of the pinned tools, so the cap scales instead of sitting at 128", () => {
    const at128 = bind({ limits: { maxToolDefinitions: 128, bindBudget: 512 } }).allowedToolNames.length;
    const at256 = bind({ limits: { maxToolDefinitions: 256, bindBudget: 512 } }).allowedToolNames.length;
    expect(at128).toBe(128);
    expect(at256).toBe(256);
  });
});
