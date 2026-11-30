import { describe, expect, it } from "vitest";
import type { NotificationEvent } from "@/lib/notifications/bus";
import { mapSystemEvent, SYSTEM_EVENT_LABELS, SYSTEM_EVENT_TYPES } from "./events";

function taskEvent(
  overrides: Partial<Extract<NotificationEvent, { type: "task_completed" }>> = {},
): NotificationEvent {
  return {
    type: "task_completed",
    task_id: "task-1",
    agent_id: "agent-1",
    prompt: "Check the inbox",
    thread_id: "thread-1",
    status: "done",
    preview: "Inbox checked",
    ts: 1_000,
    ...overrides,
  };
}

function runEvent(
  overrides: Partial<Extract<NotificationEvent, { type: "run_completed" }>> = {},
): NotificationEvent {
  return {
    type: "run_completed",
    thread_id: "thread-1",
    agent_id: "agent-1",
    status: "done",
    preview: "Done",
    ts: 2_000,
    ...overrides,
  };
}

function healthEvent(
  overrides: Partial<Extract<NotificationEvent, { type: "health_alert" }>> = {},
): NotificationEvent {
  return {
    type: "health_alert",
    probe: "gmail",
    label: "Gmail",
    category: "integration",
    status: "error",
    error: "token expired",
    ts: 3_000,
    ...overrides,
  };
}

describe("system event mapping", () => {
  it("maps every exposed event type to a label", () => {
    expect(Object.keys(SYSTEM_EVENT_LABELS).sort()).toEqual([...SYSTEM_EVENT_TYPES].sort());
  });

  it("splits scheduled-task events by terminal status", () => {
    const cases = [
      ["done", "task_completed"],
      ["error", "task_failed"],
      ["skipped", "task_skipped"],
      ["cancelled", "task_cancelled"],
      ["expired", "task_expired"],
    ] as const;

    for (const [status, eventType] of cases) {
      const mapped = mapSystemEvent(taskEvent({ status }));
      expect(mapped).toMatchObject({
        event_type: eventType,
        source_agent_id: "agent-1",
        source_thread_id: "thread-1",
        source_bridge_id: null,
      });
      expect(mapped?.text).toContain(`(${eventType})`);
      expect(mapped?.text).toContain("not a message from a person");
    }
  });

  it("splits completed runs and health alerts by outcome", () => {
    expect(mapSystemEvent(runEvent())?.event_type).toBe("run_completed");
    expect(mapSystemEvent(runEvent({ status: "error" }))?.event_type).toBe("run_failed");
    expect(mapSystemEvent(healthEvent())?.event_type).toBe("health_alert");
    expect(mapSystemEvent(healthEvent({ status: "recovered", error: null }))?.event_type)
      .toBe("health_recovered");
  });

  it("keeps bridge provenance on bridge events", () => {
    const unrouted = mapSystemEvent({
      type: "bridge_unrouted",
      bridge_id: "bridge-1",
      remote_jid: "alice@jid",
      push_name: "Alice",
      is_group: false,
      preview: "hello",
      ts: 4_000,
    });
    expect(unrouted).toMatchObject({
      event_type: "bridge_unrouted",
      source_bridge_id: "bridge-1",
    });

    const status = mapSystemEvent({
      type: "bridge_status",
      bridge_id: "bridge-1",
      status: "error",
      error: "socket closed",
      paired_id: null,
      ts: 5_000,
    });
    expect(status).toMatchObject({
      event_type: "bridge_status",
      source_bridge_id: "bridge-1",
    });

    const received = mapSystemEvent({
      type: "bridge_message_received",
      bridge_id: "bridge-1",
      remote_jid: "alice@jid",
      push_name: "Alice",
      is_group: false,
      thread_id: "thread-1",
      agent_id: "agent-1",
      preview: "reply",
      ts: 6_000,
    });
    expect(received).toMatchObject({
      event_type: "bridge_message_received",
      source_bridge_id: "bridge-1",
      source_agent_id: "agent-1",
      source_thread_id: "thread-1",
    });
  });

  it("drops high-frequency bus events that are not system notifications", () => {
    expect(mapSystemEvent({
      type: "automation_activity",
      thread_id: "thread-1",
      agent_id: "agent-1",
      ts: 7_000,
    })).toBeNull();
    expect(mapSystemEvent({
      type: "thread_message_added",
      thread_id: "thread-1",
      agent_id: "agent-1",
      source: "system_signal",
      ts: 8_000,
    })).toBeNull();
  });

  it("clips long details into a single readable line", () => {
    const mapped = mapSystemEvent(taskEvent({
      prompt: `Line one\n${"x".repeat(1_000)}`,
      preview: "",
    }));
    expect(mapped?.text).not.toContain("\n\nLine one\n");
    expect(mapped?.text).toContain("Line one ");
    expect(mapped?.text).toContain("…");
  });
});
