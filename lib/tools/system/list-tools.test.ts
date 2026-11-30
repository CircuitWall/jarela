import { describe, it, expect, afterAll, beforeAll, beforeEach } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const tmpRoot = mkdtempSync(join(tmpdir(), "jarela-test-list-tools-"));
process.env.HOME = tmpRoot;
process.env.USERPROFILE = tmpRoot;
process.env.JARELA_DB_DIR = join(tmpRoot, ".jarela-dbdir");
afterAll(() => {
  try { rmSync(tmpRoot, { recursive: true, force: true }); } catch {}
});

const { getDefaultAgentToolNames, getToolCategory } = await import("../index");
const { listToolsTool } = await import("./list-tools");
const { setCategoryEnabled } = await import("@/lib/stores/builtin-tools");
const { upsertModelConfig } = await import("@/lib/stores/model-config");

interface Result {
  tools: Array<{
    name: string;
    description: string;
    category: string;
    capability: string;
    source: string;
    group: string | null;
    mcp_server: string | null;
    status: "enabled" | "disabled" | "unavailable";
    status_reason: string | null;
    permission: "enabled" | "disabled" | "unavailable";
    permission_reason: string | null;
    dependencies?: Array<{ kind: string; id: string; state: string; installable: boolean; hint: string | null }>;
    input_schema?: {
      type: "object";
      properties: Record<string, unknown>;
      required: string[];
    } | null;
  }>;
  counts: {
    total: number;
    by_source: Record<string, number>;
    by_capability: Record<string, number>;
    by_permission: Record<string, number>;
  };
}

function parse(s: string): Result {
  return JSON.parse(s) as Result;
}

beforeAll(() => {
  // A default model with no overrides, plus a named model that narrows the
  // definition cap. The capped model is deliberately not the default so a
  // turn without a routed model still resolves the global limit.
  upsertModelConfig("default-model", "anthropic", "claude-sonnet-4-5", {}, true);
  upsertModelConfig("capped-model", "anthropic", "claude-sonnet-4-5", { max_tools: 2 }, false);
});

describe("list_tools", () => {
  beforeEach(() => {
    setCategoryEnabled("Memory", true);
  });

  it("returns every built-in tool with category, capability, and source", async () => {
    const out = parse(await listToolsTool.invoke({}));
    expect(out.tools.length).toBeGreaterThan(0);
    expect(out.counts.total).toBe(out.tools.length);

    // Every entry has the documented shape.
    for (const t of out.tools) {
      expect(typeof t.name).toBe("string");
      expect(typeof t.description).toBe("string");
      expect(["read", "write", "execute"]).toContain(t.capability);
      expect(["builtin", "external", "mcp"]).toContain(t.source);
      expect(["enabled", "disabled", "unavailable"]).toContain(t.status);
      expect(["enabled", "disabled", "unavailable"]).toContain(t.permission);
    }

    // Sanity: list_tools itself is registered as builtin/Config/read.
    const self = out.tools.find((t) => t.name === "list_tools");
    expect(self).toBeDefined();
    expect(self?.source).toBe("builtin");
    expect(self?.category).toBe("Config");
    expect(self?.capability).toBe("read");
    expect(self?.permission).toBe("enabled");
  });

  it("returns globally disabled tools without granting execution permission", async () => {
    setCategoryEnabled("Memory", false);

    const defaultView = parse(await listToolsTool.invoke({ query: "memory_read" }));
    // A keyword search must still surface disabled tools with their flags
    // instead of hiding them. Match by name rather than asserting a result
    // count: the query is a substring search over descriptions too, so
    // another tool that merely mentions memory_read can legitimately match.
    expect(defaultView.tools).toContainEqual(expect.objectContaining({
      name: "memory_read",
      status: "disabled",
      status_reason: "category_disabled",
      permission: "unavailable",
      permission_reason: "category_disabled",
    }));
    expect(defaultView.tools.every((tool) => tool.permission !== "enabled")).toBe(true);
  });

  it("discovers the typed skill resource reader with its schema and no execute capability", async () => {
    const out = parse(await listToolsTool.invoke({ names: ["read_skill_resource"], include_schema: true }));
    expect(out.tools).toHaveLength(1);
    expect(out.tools[0]).toMatchObject({
      name: "read_skill_resource", category: "Skills", capability: "read", source: "builtin",
      permission: "enabled",
      input_schema: { properties: { id: { type: "string" }, path: { type: "string" } }, required: ["id", "path"] },
    });
    expect(out.tools[0].description).toContain("Never executes code");
    expect(getDefaultAgentToolNames()).toContain("read_skill_resource");
  });

  it("marks known non-Basic tools disabled for the current agent by default", async () => {
    const out = parse(await listToolsTool.invoke({ query: "gmail_" }));
    const gmail = out.tools.find((tool) => tool.name.startsWith("gmail_"));
    expect(gmail).toBeDefined();
    expect(gmail?.permission).toBe("disabled");
    expect(gmail?.permission_reason).toBe("agent_not_allowed");
  });

  it("can list/search only enabled executable tools", async () => {
    const out = parse(await listToolsTool.invoke({ query: "gmail_", scope: "enabled" }));
    expect(out.tools).toEqual([]);

    const enabled = parse(await listToolsTool.invoke({ query: "file_read", scope: "enabled" }));
    expect(enabled.tools.map((tool) => tool.name)).toContain("file_read");
    expect(enabled.tools.every((tool) => tool.permission === "enabled")).toBe(true);
  });

  it("returns exactly the requested tools when names is given", async () => {
    const out = parse(await listToolsTool.invoke({
      names: ["memory_read", "file_read"],
      include_schema: true,
    }));

    expect(out.tools.map((tool) => tool.name).sort()).toEqual(["file_read", "memory_read"]);
    expect(out.tools.every((tool) => tool.input_schema)).toBe(true);
  });

  it("describes a named tool the agent cannot execute, so skills can point at one", async () => {
    const out = parse(await listToolsTool.invoke({ names: ["gmail_search"], scope: "enabled" }));

    // scope="enabled" would normally drop it; an exact lookup still describes it.
    expect(out.tools).toHaveLength(1);
    expect(out.tools[0]).toMatchObject({ name: "gmail_search", permission: "disabled" });
  });

  it("returns nothing for an unknown exact name instead of fuzzy matches", async () => {
    const out = parse(await listToolsTool.invoke({ names: ["memory"] }));
    expect(out.tools).toEqual([]);
  });

  it("defaults uncategorized incoming tools to Other", () => {
    expect(getToolCategory("not_registered_anywhere")).toBe("Other");
  });

  it("defaults Basic category tools for every agent", () => {
    const defaults = getDefaultAgentToolNames();
    expect(defaults).toEqual(expect.arrayContaining([
      "memory_read",
      "file_read",
      "web_search",
      "schedule_task",
      "read_skill",
      "list_tools",
      "invoke_tool",
      "local_exec",
      "terminal",
      "workflow_progress",
    ]));
    expect(defaults).not.toEqual(expect.arrayContaining([
      "claude_delegate",
      "claude_delegate_status",
      "codex_delegate",
      "codex_delegate_status",
      "terminal_open",
      "terminal_exec",
      "terminal_send",
      "terminal_read",
      "terminal_close",
      "terminal_list",
    ]));
    expect(getToolCategory("workflow_progress")).toBe("Agent");
  });

  it("filters by capability", async () => {
    const out = parse(await listToolsTool.invoke({ capability: "read" }));
    expect(out.tools.every((t) => t.capability === "read")).toBe(true);
    expect(out.counts.total).toBe(out.tools.length);
  });

  it("filters by source", async () => {
    const out = parse(await listToolsTool.invoke({ source: "builtin" }));
    expect(out.tools.every((t) => t.source === "builtin")).toBe(true);
  });

  it("searches by tool name, category, and description", async () => {
    const byName = parse(await listToolsTool.invoke({ query: "read_skill" }));
    expect(byName.tools.map((t) => t.name)).toContain("read_skill");
    expect(byName.tools.map((t) => t.name)).not.toContain("file_read");

    const byCategory = parse(await listToolsTool.invoke({ query: "skills" }));
    expect(byCategory.tools.some((t) => t.category === "Skills")).toBe(true);
  });

  it("can include target input schemas for invoke_tool planning", async () => {
    const out = parse(await listToolsTool.invoke({ query: "list_tools", include_schema: true }));
    const self = out.tools.find((tool) => tool.name === "list_tools");

    expect(self?.input_schema).toBeDefined();
    expect(self?.input_schema?.type).toBe("object");
    expect(self?.input_schema?.properties).toHaveProperty("query");
    expect(self?.input_schema?.properties).toHaveProperty("include_schema");
  });

  it("uses the current run permission map when reporting cap-omitted tools", async () => {
    const out = parse(await listToolsTool.invoke(
      { query: "file_read", scope: "all" },
      {
        configurable: {
          agent_run_config: {
            tool_permission_map: [
              {
                name: "file_read",
                category: "Files",
                capability: "read",
                source: "builtin",
                permission: "disabled",
                permission_reason: "provider_tool_limit",
              },
            ],
          },
        },
      },
    ));

    expect(out.tools.find((tool) => tool.name === "file_read")).toMatchObject({
      permission: "disabled",
      permission_reason: "provider_tool_limit",
    });
  });

  it("applies the run model's max_tools cap instead of the global provider limit", async () => {
    const baseline = parse(await listToolsTool.invoke({}));
    const baselineEnabled = baseline.tools
      .filter((tool) => tool.permission === "enabled")
      .map((tool) => tool.name);
    expect(baselineEnabled.length).toBeGreaterThan(2);
    expect(baseline.tools.some((tool) => tool.permission_reason === "provider_tool_limit")).toBe(false);

    const capped = parse(await listToolsTool.invoke(
      {},
      { configurable: { agent_run_config: { model_config_name: "capped-model" } } },
    ));
    const cappedEnabled = capped.tools
      .filter((tool) => tool.permission === "enabled")
      .map((tool) => tool.name);
    expect(cappedEnabled).toHaveLength(2);

    // The listing itself reflects the capped permission map: every enabled
    // tool the cap omitted is reported disabled with the cap reason.
    const omitted = capped.tools.filter((tool) => tool.permission_reason === "provider_tool_limit");
    expect(omitted.every((tool) => tool.permission === "disabled")).toBe(true);
    expect(omitted.map((tool) => tool.name).sort()).toEqual(
      baselineEnabled.filter((name) => !cappedEnabled.includes(name)).sort(),
    );
  });

  it("falls back to the default model config and global limit when no model resolves", async () => {
    const noConfig = parse(await listToolsTool.invoke({}));
    expect(noConfig.tools.filter((tool) => tool.permission === "enabled").length).toBeGreaterThan(2);
    expect(noConfig.tools.some((tool) => tool.permission_reason === "provider_tool_limit")).toBe(false);

    const missing = parse(await listToolsTool.invoke(
      {},
      { configurable: { agent_run_config: { model_config_name: "missing-model" } } },
    ));
    expect(missing.tools.filter((tool) => tool.permission === "enabled").map((tool) => tool.name).sort())
      .toEqual(noConfig.tools.filter((tool) => tool.permission === "enabled").map((tool) => tool.name).sort());
    expect(missing.tools.some((tool) => tool.permission_reason === "provider_tool_limit")).toBe(false);
  });

  it("surfaces efficiency guidance for shell and file tool selection", async () => {
    const out = parse(await listToolsTool.invoke({ include_disabled: true }));
    const descriptions = new Map(out.tools.map((t) => [t.name, t.description]));

    expect(descriptions.get("file_grep")).toContain("Prefer this over local_exec/terminal");
    expect(descriptions.get("file_read")).toContain(
      "require both 1-based start_line and end_line",
    );
    expect(descriptions.get("file_read")).toContain("file_read_range_required");
    expect(descriptions.get("file_read")).toContain("read known ranges directly");
    expect(descriptions.get("file_read")).toContain("unless complete inspection is required");
    expect(descriptions.get("tool_result_get")).toContain("prefer file_grep and a bounded line-ranged file_read");
    expect(descriptions.get("file_multi_edit")).toContain("multiple file_edit round-trips");
    expect(descriptions.get("local_exec")).toContain("one-shot shell command");
    expect(descriptions.get("local_exec")).toContain("Prefer file_glob/file_grep/file_read/file_edit/file_multi_edit");
    expect(descriptions.get("terminal")).toContain("action='run' for simple one-shot shell work");
  });

  it("returns empty list (not error) when filters match nothing", async () => {
    const out = parse(await listToolsTool.invoke({ source: "external", capability: "read" }));
    // The clean-tmpdir HOME has no JARELA_TOOLS_DIR, so external is empty
    // regardless of capability — verifying empty-result is a normal shape.
    expect(out.tools).toEqual([]);
    expect(out.counts.total).toBe(0);
  });

  it("reports unmet dependencies on the tools that declare them", async () => {
    const { registerTools, unregisterTools } = await import("../runtime/registry");
    const { _setDependencyStatusForTests } = await import("@/lib/dependencies/probe");
    const { tool } = await import("@langchain/core/tools");
    const { z } = await import("zod");

    const spec = { kind: "node-package" as const, id: "@scope/list-tools-dep" };
    registerTools(
      "Web",
      "read",
      [tool(async () => "ok", { name: "dep_list_probe", description: "probe", schema: z.object({}) })],
      undefined,
      [spec],
    );
    _setDependencyStatusForTests(spec, "missing");

    try {
      const out = parse(await listToolsTool.invoke({ names: ["dep_list_probe"] }));
      expect(out.tools[0]).toMatchObject({
        permission: "unavailable",
        permission_reason: "dependency_missing",
        dependencies: [
          expect.objectContaining({ kind: "node-package", id: "@scope/list-tools-dep", state: "missing", installable: true }),
        ],
      });
    } finally {
      unregisterTools(["dep_list_probe"]);
    }
  });
});
