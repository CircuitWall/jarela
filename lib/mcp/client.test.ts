import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type { McpServerRow } from "@/lib/stores/mcp-servers";

const mcpToolsByServer = vi.hoisted(() => new Map<string, unknown[]>());
const mcpAdapterConfigs = vi.hoisted(() => [] as unknown[]);
const mcpFailuresByServer = vi.hoisted(() => new Map<string, number>());
const signalMocks = vi.hoisted(() => ({
  recordToolsetChangesForAgents: vi.fn(),
}));

const agentConfigMocks = vi.hoisted(() => ({
  removeToolsFromAgentConfigs: vi.fn(),
}));

vi.mock("@/lib/lifecycle/system-signals", () => signalMocks);

vi.mock("@/lib/stores/agent-configs", () => agentConfigMocks);

vi.mock("@/lib/env/allowlist", () => ({
  getInjectedSubprocessEnv: vi.fn(() => ({})),
}));

vi.mock("@/lib/tools/security/subprocess-env", () => ({
  getFullShellEnv: vi.fn(() => ({})),
}));

vi.mock("@/lib/stores/mcp-servers", () => ({
  listMcpServers: vi.fn(() => []),
  setMcpServerError: vi.fn(),
}));

vi.mock("@langchain/mcp-adapters", () => ({
  MCPAdapter: class {
    private opts: { servers: Record<string, unknown> };

    constructor(opts: { servers: Record<string, unknown> }) {
      this.opts = opts;
      mcpAdapterConfigs.push(opts);
    }

    async listTools() {
      const serverName = Object.keys(this.opts.servers)[0];
      const remaining = mcpFailuresByServer.get(serverName) ?? 0;
      if (remaining > 0) {
        mcpFailuresByServer.set(serverName, remaining - 1);
        throw new Error("MCP error -32000: Connection closed");
      }
      return mcpToolsByServer.get(serverName) ?? [];
    }

    async close() {}
  },
}));

import { getInjectedSubprocessEnv } from "@/lib/env/allowlist";
import { recordToolsetChangesForAgents } from "@/lib/lifecycle/system-signals";
import { removeToolsFromAgentConfigs } from "@/lib/stores/agent-configs";
import { listMcpServers } from "@/lib/stores/mcp-servers";
import { getFullShellEnv } from "@/lib/tools/security/subprocess-env";

const mockedGetInjected = vi.mocked(getInjectedSubprocessEnv);
const mockedGetFullShellEnv = vi.mocked(getFullShellEnv);
const mockedListMcpServers = vi.mocked(listMcpServers);
const mockedRecordToolsetChanges = vi.mocked(recordToolsetChangesForAgents);
const mockedRemoveTools = vi.mocked(removeToolsFromAgentConfigs);

describe("buildSubprocessEnv", () => {
  const originalEnv = { ...process.env };

  beforeEach(() => {
    process.env = { ...originalEnv, PATH: "/usr/bin:/bin" };
    mockedGetInjected.mockReset();
    mockedGetInjected.mockReturnValue({});
    mockedGetFullShellEnv.mockReset();
    mockedGetFullShellEnv.mockReturnValue({});
    mockedListMcpServers.mockReset();
    mockedListMcpServers.mockReturnValue([]);
    mcpToolsByServer.clear();
    mcpAdapterConfigs.length = 0;
    mcpFailuresByServer.clear();
    mockedRecordToolsetChanges.mockReset();
    mockedRemoveTools.mockReset();
    mockedRemoveTools.mockReturnValue(0);
    vi.resetModules();
  });

  function filesystemRow(): McpServerRow {
    return {
      name: "filesystem",
      transport: "stdio",
      spec: JSON.stringify({ command: "node" }),
      enabled: 1,
      last_error: null,
      created_at: "2026-01-01T00:00:00.000Z",
      updated_at: "2026-01-01T00:00:00.000Z",
    };
  }

  function readFileTool(
    invoke: (input: unknown, config?: unknown) => Promise<unknown>,
    annotations: Record<string, unknown> = {},
  ): Record<string, unknown> {
    return {
      name: "read_file",
      description: "Read a file",
      invoke,
      metadata: { annotations },
    };
  }

  function namedTool(name: string): Record<string, unknown> {
    return { name, description: name, invoke: async () => "ok" };
  }

  afterEach(() => {
    process.env = { ...originalEnv };
  });

  describe("getMcpTools", () => {
    it("records the source MCP server for each loaded tool", async () => {
      mockedListMcpServers.mockReturnValue([
        {
          name: "filesystem",
          transport: "stdio",
          spec: JSON.stringify({ command: "node" }),
          enabled: 1,
          last_error: null,
          created_at: "2026-01-01T00:00:00.000Z",
          updated_at: "2026-01-01T00:00:00.000Z",
        },
      ]);
      mcpToolsByServer.set("filesystem", [
        {
          name: "read_file",
          description: "Read a file",
          metadata: { annotations: { category: "Files", credentials_required: ["fs_token"] } },
        },
      ]);

      const { getMcpTools, getMcpToolMeta } = await import("./client");
      await getMcpTools();

      expect(mcpAdapterConfigs[0]).toMatchObject({
        servers: {
          filesystem: {
            transport: "stdio",
            mode: "auto",
            elicitation: false,
          },
        },
        prefixToolNameWithServerName: false,
        onConnectionError: "throw",
        afterToolCall: expect.any(Function),
      });
      expect(getMcpToolMeta("read_file")).toMatchObject({
        category: "Files",
        credentials_required: ["fs_token"],
        server_name: "filesystem",
      });
    });

    it("retries a failed server after the backoff window", async () => {
      const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
      let now = Date.now();
      const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => now);
      try {
        mockedListMcpServers.mockReturnValue([filesystemRow()]);
        mcpFailuresByServer.set("filesystem", 1);
        mcpToolsByServer.set("filesystem", [readFileTool(async () => "ok")]);
        const { getMcpTools } = await import("./client");

        expect(await getMcpTools()).toHaveLength(0);
        expect(mcpAdapterConfigs).toHaveLength(1);

        expect(await getMcpTools()).toHaveLength(0);
        expect(mcpAdapterConfigs).toHaveLength(1);

        now += 5_001;
        expect(await getMcpTools()).toHaveLength(1);
        expect(mcpAdapterConfigs).toHaveLength(2);
      } finally {
        nowSpy.mockRestore();
        consoleError.mockRestore();
      }
    });

    it("reconnects and retries a read-only tool after its transport closes", async () => {
      mockedListMcpServers.mockReturnValue([filesystemRow()]);
      const invoke = vi.fn()
        .mockRejectedValueOnce(new Error("MCP error -32000: Connection closed"))
        .mockResolvedValueOnce("ok");
      mcpToolsByServer.set("filesystem", [
        readFileTool(invoke, { readOnlyHint: true }),
      ]);
      const { getMcpTools } = await import("./client");

      const tools = await getMcpTools();
      await expect(tools[0].invoke({ path: "a" }, {})).resolves.toBe("ok");
      expect(invoke).toHaveBeenCalledTimes(2);
      expect(mcpAdapterConfigs).toHaveLength(2);
    });

    it("reconnects but does not replay a side-effecting tool", async () => {
      mockedListMcpServers.mockReturnValue([filesystemRow()]);
      const invoke = vi.fn()
        .mockRejectedValueOnce(new Error("MCP error -32000: Connection closed"));
      mcpToolsByServer.set("filesystem", [readFileTool(invoke)]);
      const { getMcpTools } = await import("./client");

      const tools = await getMcpTools();
      await expect(tools[0].invoke({ path: "a" }, {})).rejects.toThrow(/not retried/);
      expect(invoke).toHaveBeenCalledTimes(1);
      expect(mcpAdapterConfigs).toHaveLength(2);
    });

    it("does not reconnect for ordinary tool errors", async () => {
      mockedListMcpServers.mockReturnValue([filesystemRow()]);
      const invoke = vi.fn().mockRejectedValueOnce(new Error("invalid arguments"));
      mcpToolsByServer.set("filesystem", [readFileTool(invoke)]);
      const { getMcpTools } = await import("./client");

      const tools = await getMcpTools();
      await expect(tools[0].invoke({ path: "a" }, {})).rejects.toThrow("invalid arguments");
      expect(mcpAdapterConfigs).toHaveLength(1);
    });

    it("seeds the per-server baseline on first load without notifying", async () => {
      mockedListMcpServers.mockReturnValue([filesystemRow()]);
      mcpToolsByServer.set("filesystem", [
        namedTool("read_file"),
        namedTool("list_dir"),
      ]);
      const { getMcpTools } = await import("./client");

      await getMcpTools();

      expect(mockedRecordToolsetChanges).not.toHaveBeenCalled();
    });

    it("notifies once when a successful reload changes a server's tool set", async () => {
      mockedListMcpServers.mockReturnValue([filesystemRow()]);
      mcpToolsByServer.set("filesystem", [
        namedTool("read_file"),
        namedTool("list_dir"),
      ]);
      const { getMcpTools, invalidateMcpTools } = await import("./client");

      await getMcpTools();
      expect(mockedRecordToolsetChanges).not.toHaveBeenCalled();

      mcpToolsByServer.set("filesystem", [
        namedTool("read_file"),
        namedTool("write_file"),
      ]);
      invalidateMcpTools();
      await getMcpTools();

      expect(mockedRecordToolsetChanges).toHaveBeenCalledTimes(1);
      const changes = mockedRecordToolsetChanges.mock.calls[0][0];
      expect(changes).toHaveLength(1);
      expect(changes[0]).toMatchObject({
        server: "filesystem",
        added: ["write_file"],
        removed: ["list_dir"],
      });
      expect(changes[0].before).toEqual(new Set(["read_file", "list_dir"]));
      expect(changes[0].after).toEqual(new Set(["read_file", "write_file"]));
    });

    it("does not notify when a reload returns the same tool set", async () => {
      mockedListMcpServers.mockReturnValue([filesystemRow()]);
      mcpToolsByServer.set("filesystem", [namedTool("read_file")]);
      const { getMcpTools, invalidateMcpTools } = await import("./client");

      await getMcpTools();
      invalidateMcpTools();
      await getMcpTools();

      expect(mockedRecordToolsetChanges).not.toHaveBeenCalled();
    });

    it("keeps the previous baseline when a reload fails", async () => {
      const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
      try {
        mockedListMcpServers.mockReturnValue([filesystemRow()]);
        mcpToolsByServer.set("filesystem", [
          namedTool("read_file"),
          namedTool("list_dir"),
        ]);
        const { getMcpTools, invalidateMcpTools } = await import("./client");

        await getMcpTools();
        expect(mockedRecordToolsetChanges).not.toHaveBeenCalled();

        // The reload fails: no signal, and the old baseline must survive so a
        // later same-toolset reconnect still looks unchanged.
        mcpFailuresByServer.set("filesystem", 1);
        invalidateMcpTools();
        expect(await getMcpTools()).toHaveLength(0);
        expect(mockedRecordToolsetChanges).not.toHaveBeenCalled();

        // The next successful load diffs against the pre-failure baseline,
        // not an empty set (which would look like a first load).
        mcpToolsByServer.set("filesystem", [
          namedTool("read_file"),
          namedTool("list_dir"),
          namedTool("write_file"),
        ]);
        invalidateMcpTools(); // clear backoff so the retry runs immediately
        expect(await getMcpTools()).toHaveLength(3);

        expect(mockedRecordToolsetChanges).toHaveBeenCalledTimes(1);
        const changes = mockedRecordToolsetChanges.mock.calls[0][0];
        expect(changes).toHaveLength(1);
        expect(changes[0]).toMatchObject({
          server: "filesystem",
          added: ["write_file"],
          removed: [],
        });
        expect(changes[0].before).toEqual(new Set(["read_file", "list_dir"]));
        expect(changes[0].after).toEqual(new Set(["read_file", "list_dir", "write_file"]));
      } finally {
        consoleError.mockRestore();
      }
    });
  });

  describe("pruneMcpServerToolsFromAgents", () => {
    it("prunes the server's loaded tool names and clears the baseline", async () => {
      mockedListMcpServers.mockReturnValue([filesystemRow()]);
      mcpToolsByServer.set("filesystem", [
        namedTool("read_file"),
        namedTool("list_dir"),
      ]);
      const { getMcpTools, invalidateMcpTools, pruneMcpServerToolsFromAgents } =
        await import("./client");

      await getMcpTools(); // seeds the per-server baseline
      mockedRemoveTools.mockReturnValue(2);

      expect(pruneMcpServerToolsFromAgents("filesystem")).toBe(2);
      expect(mockedRemoveTools).toHaveBeenCalledWith(["read_file", "list_dir"]);

      // The baseline was cleared, so a server reusing the name seeds on its
      // first load instead of diffing against the deleted server's tools.
      mcpToolsByServer.set("filesystem", [
        namedTool("write_file"),
        namedTool("delete_file"),
      ]);
      invalidateMcpTools();
      await getMcpTools();
      expect(mockedRecordToolsetChanges).not.toHaveBeenCalled();
    });

    it("is a no-op when the server has no baseline", async () => {
      const { pruneMcpServerToolsFromAgents } = await import("./client");

      expect(pruneMcpServerToolsFromAgents("never-loaded")).toBe(0);
      expect(mockedRemoveTools).not.toHaveBeenCalled();
    });

    it("does not call the store for an empty baseline", async () => {
      // A successful load that exposed zero tools seeds an empty baseline;
      // pruning it must not touch agent configs.
      mockedListMcpServers.mockReturnValue([filesystemRow()]);
      mcpToolsByServer.set("filesystem", []);
      const { getMcpTools, pruneMcpServerToolsFromAgents } = await import("./client");

      await getMcpTools();

      expect(pruneMcpServerToolsFromAgents("filesystem")).toBe(0);
      expect(mockedRemoveTools).not.toHaveBeenCalled();
    });
  });

  it("merges the full-shell-env cache in, below the injected credential store", async () => {
    mockedGetFullShellEnv.mockReturnValue({ RC_ONLY_VAR: "from-rc" });
    const { buildSubprocessEnv } = await import("./client");

    const env = buildSubprocessEnv({});
    expect(env.RC_ONLY_VAR).toBe("from-rc");
    expect(env.PATH).toBe("/usr/bin:/bin");
  });

  it("lets getInjectedSubprocessEnv() win over the full-shell-env cache for the same var", async () => {
    mockedGetFullShellEnv.mockReturnValue({ SHARED: "from-rc" });
    mockedGetInjected.mockReturnValue({ SHARED: "from-store" });
    const { buildSubprocessEnv } = await import("./client");

    const env = buildSubprocessEnv({});
    expect(env.SHARED).toBe("from-store");
  });

  it("lets per-server spec.env win over the full-shell-env cache", async () => {
    mockedGetFullShellEnv.mockReturnValue({ SHARED: "from-rc" });
    const { buildSubprocessEnv } = await import("./client");

    const env = buildSubprocessEnv({ SHARED: "from-spec" });
    expect(env.SHARED).toBe("from-spec");
  });

  it("still scrubs internal vars even when the full-shell-env cache tries to set them", async () => {
    mockedGetFullShellEnv.mockReturnValue({ JARELA_DB_DIR: "/should/not/leak", NPM_TOKEN: "secret" });
    const { buildSubprocessEnv } = await import("./client");

    const env = buildSubprocessEnv({});
    expect(env.JARELA_DB_DIR).toBeUndefined();
    expect(env.NPM_TOKEN).toBeUndefined();
  });
});
