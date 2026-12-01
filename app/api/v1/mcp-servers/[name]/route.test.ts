import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const mocks = vi.hoisted(() => ({
  getMcpServer: vi.fn(),
  upsertMcpServer: vi.fn(),
  deleteMcpServer: vi.fn(),
  pruneMcpServerToolsFromAgents: vi.fn(),
  invalidateMcpTools: vi.fn(),
  mcpServerToResponse: vi.fn((row: unknown) => row),
}));

vi.mock("@/lib/stores/mcp-servers", () => ({
  getMcpServer: mocks.getMcpServer,
  upsertMcpServer: mocks.upsertMcpServer,
  deleteMcpServer: mocks.deleteMcpServer,
}));
vi.mock("@/lib/mcp/client", () => ({
  invalidateMcpTools: mocks.invalidateMcpTools,
  pruneMcpServerToolsFromAgents: mocks.pruneMcpServerToolsFromAgents,
}));
vi.mock("@/lib/api/serializers", () => ({ mcpServerToResponse: mocks.mcpServerToResponse }));

import { DELETE } from "./route";

const ctx = (name: string) => ({ params: Promise.resolve({ name }) });
const request = () =>
  new NextRequest("http://localhost/api/v1/mcp-servers/weather", { method: "DELETE" });

describe("DELETE /api/v1/mcp-servers/[name]", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("deletes the server, prunes its tools from agents, then invalidates the MCP cache", async () => {
    mocks.deleteMcpServer.mockReturnValue(true);

    const response = await DELETE(request(), ctx("weather"));

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ deleted: true });
    expect(mocks.deleteMcpServer).toHaveBeenCalledWith("weather");
    expect(mocks.pruneMcpServerToolsFromAgents).toHaveBeenCalledWith("weather");
    expect(mocks.invalidateMcpTools).toHaveBeenCalledOnce();
    const deleteOrder = mocks.deleteMcpServer.mock.invocationCallOrder[0];
    const pruneOrder = mocks.pruneMcpServerToolsFromAgents.mock.invocationCallOrder[0];
    const invalidateOrder = mocks.invalidateMcpTools.mock.invocationCallOrder[0];
    expect(deleteOrder).toBeLessThan(pruneOrder);
    expect(pruneOrder).toBeLessThan(invalidateOrder);
  });

  it("returns 404 for an unknown server without pruning or invalidating", async () => {
    mocks.deleteMcpServer.mockReturnValue(false);

    const response = await DELETE(request(), ctx("ghost"));

    expect(response.status).toBe(404);
    await expect(response.json()).resolves.toEqual({ error: "MCP server not found" });
    expect(mocks.pruneMcpServerToolsFromAgents).not.toHaveBeenCalled();
    expect(mocks.invalidateMcpTools).not.toHaveBeenCalled();
  });
});
