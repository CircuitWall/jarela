import { beforeEach, describe, expect, it, vi } from "vitest";
import type { BridgeRouteRow } from "@/lib/stores/bridges";
import type { NotificationEvent } from "@/lib/notifications/bus";

const { subscribeMock, resolveRouteMock } = vi.hoisted(() => ({
  subscribeMock: vi.fn(),
  resolveRouteMock: vi.fn(),
}));

vi.mock("@/lib/notifications/bus", () => ({
  subscribe: (listener: (event: unknown) => void) => subscribeMock(listener),
}));

vi.mock("@/lib/bridges/router", () => ({
  resolveRoute: (...args: unknown[]) => resolveRouteMock(...args),
}));

import { SystemEventsBridgeAdapter } from "./adapter";

function route(agentId: string): BridgeRouteRow {
  return { agent_id: agentId } as BridgeRouteRow;
}

const taskFailed: NotificationEvent = {
  type: "task_completed",
  task_id: "task-1",
  agent_id: "source-agent",
  prompt: "Check the inbox",
  thread_id: "source-thread",
  status: "error",
  preview: "boom",
  error: "network",
  ts: 1_000,
};

const runCompleted: NotificationEvent = {
  type: "run_completed",
  thread_id: "route-thread",
  agent_id: "route-agent",
  status: "done",
  preview: "ok",
  ts: 2_000,
};

beforeEach(() => {
  subscribeMock.mockReset();
  resolveRouteMock.mockReset();
  resolveRouteMock.mockReturnValue(route("route-agent"));
});

describe("SystemEventsBridgeAdapter", () => {
  it("subscribes on start, reports status, and lists routable event types", async () => {
    const unsubscribe = vi.fn();
    subscribeMock.mockReturnValue(unsubscribe);
    const adapter = new SystemEventsBridgeAdapter("bridge-1");
    const status = vi.fn();
    adapter.onStatusChange(status);

    await adapter.start();
    expect(subscribeMock).toHaveBeenCalledTimes(1);
    expect(status).toHaveBeenCalledWith({ status: "connected" });
    expect(adapter.listChats()).toEqual(expect.arrayContaining([
      expect.objectContaining({ remote_jid: "task_failed", name: "Scheduled task failed" }),
    ]));

    await adapter.start();
    expect(subscribeMock).toHaveBeenCalledTimes(1);

    await adapter.stop();
    expect(unsubscribe).toHaveBeenCalledTimes(1);
    expect(status).toHaveBeenLastCalledWith({ status: "disconnected" });
  });

  it("forwards an event only when its type has a route", async () => {
    subscribeMock.mockReturnValue(vi.fn());
    resolveRouteMock.mockReturnValue(null);
    const adapter = new SystemEventsBridgeAdapter("bridge-1");
    const inbound = vi.fn();
    adapter.onInboundMessage(inbound);
    await adapter.start();

    const listener = subscribeMock.mock.calls[0][0] as (event: NotificationEvent) => void;
    listener(taskFailed);
    expect(resolveRouteMock).toHaveBeenCalledWith("bridge-1", "task_failed");
    expect(inbound).not.toHaveBeenCalled();

    resolveRouteMock.mockReturnValue(route("route-agent"));
    listener(taskFailed);
    expect(inbound).toHaveBeenCalledTimes(1);
    expect(inbound).toHaveBeenCalledWith(expect.objectContaining({
      remote_jid: "task_failed",
      message_id: "task:task-1:error:1000",
      role: "system",
      is_group: false,
      sender_jid: "jarela",
      text: expect.stringContaining("Scheduled task failed"),
    }));
  });

  it("uses the event type as the filter, not the source id", async () => {
    subscribeMock.mockReturnValue(vi.fn());
    const adapter = new SystemEventsBridgeAdapter("bridge-1");
    adapter.onInboundMessage(vi.fn());
    await adapter.start();

    const listener = subscribeMock.mock.calls[0][0] as (event: NotificationEvent) => void;
    resolveRouteMock.mockImplementation((_bridge: string, eventType: string) =>
      eventType === "task_failed" ? route("route-agent") : null);
    listener(taskFailed);
    listener(runCompleted);

    expect(resolveRouteMock).toHaveBeenCalledWith("bridge-1", "task_failed");
    expect(resolveRouteMock).toHaveBeenCalledWith("bridge-1", "run_completed");
  });

  it("suppresses self-generated run and bridge events", async () => {
    subscribeMock.mockReturnValue(vi.fn());
    const adapter = new SystemEventsBridgeAdapter("bridge-1");
    const inbound = vi.fn();
    adapter.onInboundMessage(inbound);
    await adapter.start();

    const listener = subscribeMock.mock.calls[0][0] as (event: NotificationEvent) => void;

    // The route's own agent completed a run. Forwarding this would make the
    // agent trigger itself indefinitely.
    listener(runCompleted);
    expect(inbound).not.toHaveBeenCalled();

    // An event emitted by this same bridge is never re-ingested.
    listener({
      type: "bridge_status",
      bridge_id: "bridge-1",
      status: "connected",
      error: null,
      paired_id: null,
      ts: 3_000,
    });
    expect(inbound).not.toHaveBeenCalled();
  });

  it("deduplicates repeated event ids", async () => {
    subscribeMock.mockReturnValue(vi.fn());
    const adapter = new SystemEventsBridgeAdapter("bridge-1");
    const inbound = vi.fn();
    adapter.onInboundMessage(inbound);
    await adapter.start();

    const listener = subscribeMock.mock.calls[0][0] as (event: NotificationEvent) => void;
    listener(taskFailed);
    listener(taskFailed);
    expect(inbound).toHaveBeenCalledTimes(1);
  });

  it("does not ingest bus events without a system-event mapping", async () => {
    subscribeMock.mockReturnValue(vi.fn());
    const adapter = new SystemEventsBridgeAdapter("bridge-1");
    const inbound = vi.fn();
    adapter.onInboundMessage(inbound);
    await adapter.start();

    const listener = subscribeMock.mock.calls[0][0] as (event: NotificationEvent) => void;
    listener({
      type: "automation_activity",
      thread_id: "thread-1",
      agent_id: "route-agent",
      ts: 4_000,
    });
    expect(inbound).not.toHaveBeenCalled();
  });
});
