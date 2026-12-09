import { beforeEach, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import type { BridgeBatchGroupRow } from "@/lib/stores/bridge-batches";

const store = vi.hoisted(() => ({ getBridge: vi.fn() }));
const batches = vi.hoisted(() => ({ listOpenBridgeBatchGroups: vi.fn() }));
const batchPolicy = vi.hoisted(() => ({
  estimateBridgeBatchTokens: vi.fn((chars: number) => Math.ceil(chars / 4)),
}));

vi.mock("@/lib/stores/bridges", () => store);
vi.mock("@/lib/stores/bridge-batches", () => batches);
vi.mock("@/lib/bridges/batch-policy", () => batchPolicy);

import { GET } from "./route";

const context = () => ({ params: Promise.resolve({ id: "bridge" }) });
const request = () => new NextRequest("http://localhost/api/v1/bridges/bridge/batches");

const group: BridgeBatchGroupRow = {
  bridge_id: "bridge",
  remote_jid: "5511999999999@s.whatsapp.net",
  route_id: "route",
  batch_key: "user:5511999999999",
  role: "user",
  sender_name: "Alice",
  flush_at: "2026-12-09T12:00:00Z",
  count: 3,
  chars: 41,
  first_received_at: "2026-12-09T11:30:00Z",
};

beforeEach(() => {
  vi.clearAllMocks();
  store.getBridge.mockReturnValue({ id: "bridge" });
  batches.listOpenBridgeBatchGroups.mockReturnValue([]);
  batchPolicy.estimateBridgeBatchTokens.mockImplementation((chars: number) => Math.ceil(chars / 4));
});

it("returns the standard 404 body for an unknown bridge", async () => {
  store.getBridge.mockReturnValue(null);
  const res = await GET(request(), context());
  expect(res.status).toBe(404);
  await expect(res.json()).resolves.toEqual({ error: "not found" });
  expect(batches.listOpenBridgeBatchGroups).not.toHaveBeenCalled();
});

it("returns an empty group list for a bridge with no pending batches", async () => {
  const res = await GET(request(), context());
  expect(res.status).toBe(200);
  await expect(res.json()).resolves.toEqual({ groups: [] });
  expect(batches.listOpenBridgeBatchGroups).toHaveBeenCalledWith("bridge");
});

it("maps pending groups to the client shape with estimated tokens", async () => {
  batches.listOpenBridgeBatchGroups.mockReturnValue([group]);
  const res = await GET(request(), context());
  expect(res.status).toBe(200);
  await expect(res.json()).resolves.toEqual({
    groups: [{
      bridge_id: group.bridge_id,
      route_id: group.route_id,
      remote_jid: group.remote_jid,
      sender_name: group.sender_name,
      count: 3,
      chars: 41,
      estimated_tokens: 11,
      first_received_at: group.first_received_at,
      flush_at: group.flush_at,
    }],
  });
});
