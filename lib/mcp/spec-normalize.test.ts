import { describe, expect, it } from "vitest";
import { normalizeMcpSpecInput } from "./spec-normalize";

describe("normalizeMcpSpecInput", () => {
  it("unwraps the full Jarela wrapper", () => {
    expect(
      normalizeMcpSpecInput({
        name: "demo",
        transport: "stdio",
        spec: {
          name: "jarela-demo",
          transport: "stdio",
          enabled: true,
          spec: { command: "node", args: ["mcp/server.mjs"] },
        },
      }),
    ).toEqual({
      transport: "stdio",
      spec: { command: "node", args: ["mcp/server.mjs"] },
    });
  });

  it("uses the wrapper transport when it differs", () => {
    expect(
      normalizeMcpSpecInput({
        name: "demo",
        transport: "stdio",
        spec: {
          transport: "http",
          spec: { url: "http://127.0.0.1:4321/mcp", headers: {} },
        },
      }),
    ).toEqual({
      transport: "http",
      spec: { url: "http://127.0.0.1:4321/mcp", headers: {} },
    });
  });

  it("unwraps a standard mcpServers config by name", () => {
    expect(
      normalizeMcpSpecInput({
        name: "demo",
        transport: "stdio",
        spec: {
          mcpServers: {
            other: { command: "other" },
            demo: { command: "node", args: ["mcp/server.mjs"] },
          },
        },
      }),
    ).toEqual({
      transport: "stdio",
      spec: { command: "node", args: ["mcp/server.mjs"] },
    });
  });

  it("falls back to the first mcpServers entry", () => {
    expect(
      normalizeMcpSpecInput({
        name: "unknown",
        transport: "stdio",
        spec: { mcpServers: { first: { url: "http://127.0.0.1:1/mcp" } } },
      }),
    ).toEqual({
      transport: "http",
      spec: { url: "http://127.0.0.1:1/mcp" },
    });
  });

  it("keeps an inner stdio spec unchanged", () => {
    const spec = { command: "node", args: ["mcp/server.mjs"] };
    expect(
      normalizeMcpSpecInput({ name: "demo", transport: "stdio", spec }),
    ).toEqual({ transport: "stdio", spec });
  });

  it("keeps an inner http spec unchanged", () => {
    const spec = { url: "http://127.0.0.1:1/mcp", headers: {} };
    expect(
      normalizeMcpSpecInput({ name: "demo", transport: "http", spec }),
    ).toEqual({ transport: "http", spec });
  });

  it("does not unwrap an unrelated nested spec field", () => {
    const spec = { spec: { command: "node" } };
    expect(
      normalizeMcpSpecInput({ name: "demo", transport: "stdio", spec }),
    ).toEqual({ transport: "stdio", spec });
  });
});
