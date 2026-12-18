import { describe, expect, it } from "vitest";
import {
  formatNotificationEvent,
  isNotifiableEvent,
  notificationClickUrl,
} from "./notification-format";

const names = (id: string | null) => (id === "a1" ? "Postman" : "Jarela");

describe("notification formatting", () => {
  it("formats run completions with the agent name, tag, and deep link", () => {
    expect(formatNotificationEvent({
      type: "run_completed",
      thread_id: "thread-1",
      agent_id: "a1",
      status: "done",
      preview: "Ready",
      ts: 1,
    }, names)).toEqual({
      title: "Postman replied",
      body: "Ready",
      kind: "info",
      source: "run",
      sourceLabel: "Reply",
      tag: "run:thread-1",
      agentId: "a1",
      threadId: "thread-1",
      url: "/?agent=a1&thread=thread-1",
    });
  });

  it("formats task statuses and keeps the silent/skipped suppression rule", () => {
    expect(formatNotificationEvent({
      type: "task_completed",
      task_id: "task-1",
      thread_id: "t1",
      agent_id: "a1",
      status: "error",
      preview: "",
      error: "boom",
      silent: true,
      ts: 2,
    }, names)).toMatchObject({
      title: "Postman — scheduled task failed",
      body: "boom",
      kind: "error",
      source: "task",
      sourceLabel: "Scheduled task",
      tag: "task:task-1",
      url: "/?agent=a1&thread=t1",
    });
    expect(isNotifiableEvent({ type: "task_completed", status: "skipped" })).toBe(false);
    expect(isNotifiableEvent({ type: "task_completed", status: "done", silent: true })).toBe(false);
    expect(isNotifiableEvent({ type: "task_completed", status: "error", silent: true })).toBe(true);
    expect(isNotifiableEvent({ type: "task_completed", status: "expired", silent: true })).toBe(true);
    expect(isNotifiableEvent({ type: "health_alert" })).toBe(false);
  });

  it("formats bridge messages and non-notifiable events", () => {
    expect(formatNotificationEvent({
      type: "bridge_message_received",
      bridge_id: "b1",
      remote_jid: "group-1",
      push_name: "Alice",
      is_group: true,
      thread_id: "t1",
      agent_id: "a1",
      preview: "On my way",
      ts: 3,
    }, names)).toMatchObject({
      title: "Alice (group) → Postman",
      body: "On my way",
      sourceLabel: "WhatsApp group",
      tag: "bridge:b1:group-1",
      url: "/?agent=a1&thread=t1",
    });
    expect(formatNotificationEvent({ type: "automation_activity" }, names)).toBeNull();
    expect(notificationClickUrl(null, "t1")).toBe("/");
    expect(notificationClickUrl(null, null)).toBe("/");
  });
});
