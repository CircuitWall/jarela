import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const mocks = vi.hoisted(() => ({
  getMcpServer: vi.fn(),
  listMcpServers: vi.fn(),
  upsertMcpServer: vi.fn(),
  invalidateMcpTools: vi.fn(),
  mcpServerToResponse: vi.fn((row: unknown) => row),
}));

vi.mock("@/lib/stores/mcp-servers", () => ({
  getMcpServer: mocks.getMcpServer,
  listMcpServers: mocks.listMcpServers,
  upsertMcpServer: mocks.upsertMcpServer,
}));
vi.mock("@/lib/mcp/client", () => ({ invalidateMcpTools: mocks.invalidateMcpTools }));
vi.mock("@/lib/api/serializers", () => ({ mcpServerToResponse: mocks.mcpServerToResponse }));

import { POST } from "./route";

function createRequest(name: string, body?: Record<string, unknown>): NextRequest {
  return new NextRequest("http://localhost/api/v1/mcp-servers", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(
      body ?? { name, transport: "stdio", spec: { command: "node", args: [] } },
    ),
  });
}

describe("POST /api/v1/mcp-servers", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.getMcpServer.mockReturnValue(null);
    mocks.upsertMcpServer.mockImplementation((input) => ({ ...input, created_at: "now" }));
  });

  it("rejects an existing name instead of replacing its saved configuration", async () => {
    mocks.getMcpServer.mockReturnValue({ name: "weather" });

    const response = await POST(createRequest("weather"));

    expect(response.status).toBe(409);
    expect(mocks.upsertMcpServer).not.toHaveBeenCalled();
    expect(mocks.invalidateMcpTools).not.toHaveBeenCalled();
  });

  it("creates a new server", async () => {
    const response = await POST(createRequest("weather"));

    expect(response.status).toBe(201);
    expect(mocks.upsertMcpServer).toHaveBeenCalledWith(expect.objectContaining({ name: "weather" }));
    expect(mocks.invalidateMcpTools).toHaveBeenCalledOnce();
  });

  it("unwraps a full standard wrapper before saving", async () => {
    const response = await POST(
      createRequest("demo", {
        name: "demo",
        transport: "stdio",
        spec: {
          name: "jarela-demo",
          transport: "stdio",
          enabled: true,
          spec: { command: "node", args: ["mcp/server.mjs"] },
        },
      }),
    );

    expect(response.status).toBe(201);
    expect(mocks.upsertMcpServer).toHaveBeenCalledWith(
      expect.objectContaining({
        name: "demo",
        transport: "stdio",
        spec: { command: "node", args: ["mcp/server.mjs"] },
      }),
    );
  });
});