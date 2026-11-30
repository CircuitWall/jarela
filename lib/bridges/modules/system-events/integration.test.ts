import { afterEach, describe, expect, it, vi } from "vitest";
import { createBridge, createRoute, deleteBridge } from "@/lib/stores/bridges";
import { publish } from "@/lib/notifications/bus";
import { SystemEventsBridgeAdapter } from "./adapter";

const adapters: SystemEventsBridgeAdapter[] = [];
const bridgeIds: string[] = [];

afterEach(async () => {
  for (const adapter of adapters.splice(0)) await adapter.stop();
  for (const bridgeId of bridgeIds.splice(0)) deleteBridge(bridgeId);
});

function makeBridge() {
  const bridge = createBridge({ kind: "system-events", name: "test system events" });
  bridgeIds.push(bridge.id);
  const adapter = new SystemEventsBridgeAdapter(bridge.id);
  adapters.push(adapter);
  return { bridge, adapter };
}

describe("system-events bridge integration", () => {
  it("delivers only event types selected by routes", async () => {
    const { bridge, adapter } = makeBridge();
    createRoute({
      bridge_id: bridge.id,
      remote_jid: "task_failed, health_alert",
      agent_id: "agent-1",
    });
    const inbound = vi.fn();
    adapter.onInboundMessage(inbound);
    await adapter.start();

    publish({
      type: "task_completed",
      task_id: "task-1",
      agent_id: "agent-1",
      prompt: "Check the inbox",
      thread_id: "thread-1",
      status: "error",
      preview: "boom",
      error: "network",
      ts: 1_000,
    });
    publish({
      type: "health_alert",
      probe: "gmail",
      label: "Gmail",
      category: "integration",
      status: "auth_failed",
      error: "token expired",
      ts: 1_001,
    });
    publish({
      type: "task_completed",
      task_id: "task-2",
      agent_id: "agent-1",
      prompt: "Check the inbox",
      thread_id: "thread-1",
      status: "done",
      preview: "ok",
      ts: 1_002,
    });

    expect(inbound).toHaveBeenCalledTimes(2);
    expect(inbound.mock.calls.map(([message]) => message.remote_jid)).toEqual([
      "task_failed",
      "health_alert",
    ]);
    expect(inbound.mock.calls[0][0].role).toBe("system");
  });

  it("does not re-ingest events produced by its own agent run", async () => {
    const { bridge, adapter } = makeBridge();
    createRoute({
      bridge_id: bridge.id,
      remote_jid: "*",
      agent_id: "agent-1",
    });
    const inbound = vi.fn();
    adapter.onInboundMessage(inbound);
    await adapter.start();

    // The route's own agent completed a run: this must not trigger another.
    publish({
      type: "run_completed",
      thread_id: "thread-1",
      agent_id: "agent-1",
      status: "done",
      preview: "done",
      ts: 2_000,
    });
    expect(inbound).not.toHaveBeenCalled();

    // A run from another agent is a legitimate notification.
    publish({
      type: "run_completed",
      thread_id: "thread-2",
      agent_id: "agent-2",
      status: "done",
      preview: "done",
      ts: 2_001,
    });
    expect(inbound).toHaveBeenCalledTimes(1);

    // Events emitted by this bridge itself never loop back.
    publish({
      type: "bridge_message_received",
      bridge_id: bridge.id,
      remote_jid: "task_failed",
      push_name: "Jarela system",
      is_group: false,
      thread_id: "thread-1",
      agent_id: "agent-1",
      preview: "reply",
      ts: 2_002,
    });
    expect(inbound).toHaveBeenCalledTimes(1);
  });
});
