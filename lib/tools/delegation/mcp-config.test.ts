import { beforeEach, describe, expect, it, vi } from "vitest";

type Row = {
  name: string;
  transport: "stdio" | "http";
  spec: string;
  enabled: number;
  last_error: string | null;
  created_at: string;
  updated_at: string;
};

const store = vi.hoisted(() => ({
  rows: new Map<string, {
    name: string;
    transport: "stdio" | "http";
    spec: string;
    enabled: number;
    last_error: string | null;
    created_at: string;
    updated_at: string;
  }>(),
  failing: new Set<string>(),
  reads: [] as string[],
}));

vi.mock("@/lib/stores/mcp-servers", () => ({
  getMcpServer: (name: string) => {
    store.reads.push(name);
    if (store.failing.has(name)) throw new Error("failed to decrypt spec");
    return store.rows.get(name) ?? null;
  },
}));

const { buildMcpServers } = await import("./mcp-config");

function row(overrides: Partial<Row> & Pick<Row, "name" | "transport" | "spec">): Row {
  return {
    enabled: 1,
    last_error: null,
    created_at: "",
    updated_at: "",
    ...overrides,
  };
}

beforeEach(() => {
  store.rows = new Map();
  store.failing = new Set();
  store.reads = [];
});

describe("buildMcpServers", () => {
  it("returns an empty map for empty or absent names without touching the store", () => {
    expect(buildMcpServers()).toEqual({});
    expect(buildMcpServers([])).toEqual({});
    expect(store.reads).toEqual([]);
  });

  it("projects stdio and http specs into the SDK shapes", () => {
    store.rows.set("repo", row({
      name: "repo",
      transport: "stdio",
      spec: JSON.stringify({ command: "node", args: ["server.js", "--flag", 7], env: { TOKEN: "test-token", N: 1 } }),
    }));
    store.rows.set("docs", row({
      name: "docs",
      transport: "http",
      spec: JSON.stringify({ url: "https://mcp.example.test/docs", headers: { Authorization: "Bearer test-token" } }),
    }));

    expect(buildMcpServers(["repo", "docs"])).toEqual({
      repo: { command: "node", args: ["server.js", "--flag"], env: { TOKEN: "test-token" } },
      docs: { type: "http", url: "https://mcp.example.test/docs", headers: { Authorization: "Bearer test-token" } },
    });
  });

  it("skips unknown, disabled, malformed, and undecryptable servers without throwing", () => {
    store.rows.set("good", row({ name: "good", transport: "stdio", spec: JSON.stringify({ command: "node" }) }));
    store.rows.set("bad-json", row({ name: "bad-json", transport: "stdio", spec: "{not json" }));
    store.rows.set("bad-shape", row({ name: "bad-shape", transport: "stdio", spec: JSON.stringify({ args: ["x"] }) }));
    store.rows.set("disabled", row({
      name: "disabled",
      transport: "stdio",
      spec: JSON.stringify({ command: "node" }),
      enabled: 0,
    }));
    store.failing.add("undecryptable");

    const names = ["good", "bad-json", "bad-shape", "disabled", "undecryptable", "missing"];
    expect(() => buildMcpServers(names)).not.toThrow();
    expect(buildMcpServers(names)).toEqual({ good: { command: "node" } });
  });

  it("trims names, ignores blanks, and reads each server once", () => {
    store.rows.set("repo", row({ name: "repo", transport: "stdio", spec: JSON.stringify({ command: "node" }) }));
    expect(buildMcpServers([" repo ", "", "repo"])).toEqual({ repo: { command: "node" } });
    expect(store.reads).toEqual(["repo"]);
  });
});
