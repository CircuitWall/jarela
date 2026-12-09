import { beforeEach, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import type { BridgeRouteRow } from "@/lib/stores/bridges";

const store = vi.hoisted(() => ({
  getBridge: vi.fn(), listRoutes: vi.fn(), createRoute: vi.fn(), getRoute: vi.fn(), updateRoute: vi.fn(),
}));
const agentConfigs = vi.hoisted(() => ({ getAgentConfig: vi.fn(() => ({ id: "agent" })) }));
const modelConfig = vi.hoisted(() => ({ resolveRunnableModelConfig: vi.fn(), getModelParams: vi.fn() }));
const batchPolicy = vi.hoisted(() => ({
  bridgeBatchCapTokens: vi.fn(() => 8000),
  estimateBridgeBatchTokens: vi.fn((chars: number) => Math.ceil(chars / 4)),
  BRIDGE_BATCH_MAX_WINDOW_MS: 86_400_000,
}));

vi.mock("@/lib/stores/bridges", () => store);
vi.mock("@/lib/stores/agent-configs", () => agentConfigs);
vi.mock("@/lib/stores/model-config", () => modelConfig);
vi.mock("@/lib/bridges/batch-policy", () => batchPolicy);

import { GET, POST } from "./route";
import { PATCH } from "./[route_id]/route";

const row: BridgeRouteRow = {
  id: "route", bridge_id: "bridge", remote_jid: "*", agent_id: "agent",
  label: null, silent_mode: 1, respond_to: "counterpart", batch_window_ms: 0, last_seen_ts: 123,
  created_at: "2026-10-31T00:00:00Z", updated_at: "2026-10-31T01:00:00Z",
};
const expected = {
  id: row.id, bridge_id: row.bridge_id, remote_jid: row.remote_jid, agent_id: row.agent_id,
  label: null, silent_mode: true, respond_to: "counterpart",
  batch_window_ms: 0, batch_cap_tokens: 8000,
  created_at: row.created_at, updated_at: row.updated_at,
};
const context = () => ({ params: Promise.resolve({ id: "bridge", route_id: "route" }) });
const request = (method: string, body: unknown) => new NextRequest("http://localhost/api/v1/bridges/bridge/routes", {
  method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
});

beforeEach(() => {
  vi.clearAllMocks();
  store.getBridge.mockReturnValue({ id: "bridge" });
  store.listRoutes.mockReturnValue([row]);
  store.createRoute.mockReturnValue(row);
  store.getRoute.mockReturnValue(row);
  store.updateRoute.mockReturnValue(row);
  agentConfigs.getAgentConfig.mockReturnValue({ id: "agent" });
  modelConfig.resolveRunnableModelConfig.mockReturnValue({
    name: "default", provider: "anthropic", model_id: "claude", params: "{}",
  });
  modelConfig.getModelParams.mockReturnValue({});
  batchPolicy.bridgeBatchCapTokens.mockReturnValue(8000);
});

it("keeps list, create and patch response fields identical and the watermark private", async () => {
  const list = await GET(new NextRequest("http://localhost/api/v1/bridges/bridge/routes"), context());
  const create = await POST(request("POST", { remote_jid: "*", agent_id: "agent", silent_mode: true }), context());
  const patch = await PATCH(request("PATCH", { label: "Synthetic" }), context());
  expect([list.status, create.status, patch.status]).toEqual([200, 201, 200]);
  await expect(list.json()).resolves.toEqual([expected]);
  await expect(create.json()).resolves.toEqual(expected);
  await expect(patch.json()).resolves.toEqual(expected);
});

it("retains missing-resource errors instead of trying to serialize absent rows", async () => {
  store.getBridge.mockReturnValue(null);
  store.getRoute.mockReturnValue(null);
  const list = await GET(new NextRequest("http://localhost/api/v1/bridges/bridge/routes"), context());
  const patch = await PATCH(request("PATCH", {}), context());
  expect([list.status, patch.status]).toEqual([404, 404]);
  await expect(list.json()).resolves.toEqual({ error: "not found" });
  await expect(patch.json()).resolves.toEqual({ error: "not found" });
});

it("retains the unknown-agent validation on create and patch", async () => {
  agentConfigs.getAgentConfig.mockReturnValue(null);
  const create = await POST(request("POST", { remote_jid: "*", agent_id: "missing" }), context());
  const patch = await PATCH(request("PATCH", { agent_id: "missing" }), context());
  expect([create.status, patch.status]).toEqual([400, 400]);
  await expect(create.json()).resolves.toEqual({ error: "agent missing not found" });
  await expect(patch.json()).resolves.toEqual({ error: "agent missing not found" });
});

it("accepts the device reply gate on create and patch and forwards it to the store", async () => {
  const deviceRow: BridgeRouteRow = { ...row, respond_to: "device" };
  store.createRoute.mockReturnValue(deviceRow);
  store.updateRoute.mockReturnValue(deviceRow);
  const create = await POST(
    request("POST", { remote_jid: "*", agent_id: "agent", respond_to: "device" }),
    context(),
  );
  const patch = await PATCH(request("PATCH", { respond_to: "device" }), context());
  expect([create.status, patch.status]).toEqual([201, 200]);
  expect(store.createRoute).toHaveBeenCalledWith(
    expect.objectContaining({ respond_to: "device" }),
  );
  expect(store.updateRoute).toHaveBeenCalledWith(
    "route",
    expect.objectContaining({ respond_to: "device" }),
  );
  await expect(create.json()).resolves.toEqual({ ...expected, respond_to: "device" });
  await expect(patch.json()).resolves.toEqual({ ...expected, respond_to: "device" });
});

it("maps a duplicate-chat UNIQUE violation on create and patch to the same 409", async () => {
  const duplicateChat = () => new Error("UNIQUE constraint failed: bridge_routes.bridge_id, bridge_routes.remote_jid");
  store.createRoute.mockImplementation(() => { throw duplicateChat(); });
  store.updateRoute.mockImplementation(() => { throw duplicateChat(); });
  const create = await POST(request("POST", { remote_jid: "*", agent_id: "agent" }), context());
  const patch = await PATCH(request("PATCH", { label: "Synthetic" }), context());
  expect([create.status, patch.status]).toEqual([409, 409]);
  await expect(create.json()).resolves.toEqual({ error: "That chat is already routed." });
  await expect(patch.json()).resolves.toEqual({ error: "That chat is already routed." });
});

it("derives batch_cap_tokens from the route agent's resolved runnable model", async () => {
  const list = await GET(new NextRequest("http://localhost/api/v1/bridges/bridge/routes"), context());
  expect(list.status).toBe(200);
  await expect(list.json()).resolves.toEqual([expected]);
  expect(batchPolicy.bridgeBatchCapTokens).toHaveBeenCalledWith({
    provider: "anthropic", model_id: "claude", params: {},
  });
});

it("falls back to the null-model cap when the route agent is missing", async () => {
  agentConfigs.getAgentConfig.mockReturnValue(null);
  const list = await GET(new NextRequest("http://localhost/api/v1/bridges/bridge/routes"), context());
  expect(list.status).toBe(200);
  await expect(list.json()).resolves.toEqual([expected]);
  expect(batchPolicy.bridgeBatchCapTokens).toHaveBeenCalledWith(null);
});

it("accepts a batch window on create and patch and forwards it to the store", async () => {
  const batchedRow: BridgeRouteRow = { ...row, batch_window_ms: 3_600_000 };
  store.createRoute.mockReturnValue(batchedRow);
  store.updateRoute.mockReturnValue(batchedRow);
  const create = await POST(
    request("POST", { remote_jid: "*", agent_id: "agent", batch_window_ms: 3_600_000 }),
    context(),
  );
  const patch = await PATCH(request("PATCH", { batch_window_ms: 3_600_000 }), context());
  expect([create.status, patch.status]).toEqual([201, 200]);
  expect(store.createRoute).toHaveBeenCalledWith(
    expect.objectContaining({ batch_window_ms: 3_600_000 }),
  );
  expect(store.updateRoute).toHaveBeenCalledWith(
    "route",
    expect.objectContaining({ batch_window_ms: 3_600_000 }),
  );
  await expect(create.json()).resolves.toEqual({ ...expected, batch_window_ms: 3_600_000 });
  await expect(patch.json()).resolves.toEqual({ ...expected, batch_window_ms: 3_600_000 });
});

it.each([-1, 1.5, 86_400_001])("rejects an invalid batch window %s on create and patch", async (value) => {
  const create = await POST(
    request("POST", { remote_jid: "*", agent_id: "agent", batch_window_ms: value }),
    context(),
  );
  const patch = await PATCH(request("PATCH", { batch_window_ms: value }), context());
  expect([create.status, patch.status]).toEqual([400, 400]);
  expect(store.createRoute).not.toHaveBeenCalled();
  expect(store.updateRoute).not.toHaveBeenCalled();
});
