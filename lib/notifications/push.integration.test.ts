import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const webpush = vi.hoisted(() => ({
  generateVAPIDKeys: vi.fn(() => ({ publicKey: "vapid-public-key", privateKey: "vapid-private-key" })),
  sendNotification: vi.fn(async () => undefined),
}));

vi.mock("web-push", () => ({ ...webpush }));

const { getDb } = await import("@/lib/db");
const { setNotificationSettings } = await import("@/lib/stores/app-settings");
const { GET: getPushConfig } = await import("@/app/api/v1/push/route");
const { POST: subscribePush } = await import("@/app/api/v1/push/subscriptions/route");
const { DELETE: unsubscribePush } = await import("@/app/api/v1/push/subscriptions/[id]/route");
const { pushSubscriptionCount } = await import("@/lib/stores/push-subscriptions");
const { pushEventToSubscribers } = await import("@/lib/notifications/push");
const { formatNotificationEvent } = await import("@/api/notification-format");

function jsonRequest(url: string, method: string, body?: unknown): NextRequest {
  return new NextRequest(url, {
    method,
    ...(body === undefined ? {} : {
      body: JSON.stringify(body),
      headers: { "content-type": "application/json" },
    }),
  });
}

const keys = { p256dh: "p256dh-key", auth: "auth-key" };

beforeEach(() => {
  getDb().prepare("DELETE FROM push_subscriptions").run();
  // Keep this integration test independent of the wall clock (ADR-0155: quiet
  // hours default to enabled 22:00-08:00 local).
  setNotificationSettings({ quiet_hours: { enabled: false } });
  webpush.sendNotification.mockReset();
  webpush.sendNotification.mockResolvedValue(undefined);
});

afterEach(() => {
  vi.clearAllMocks();
});

describe("PWA push integration", () => {
  it("serves config, stores subscriptions, delivers a formatted event, and deletes", async () => {
    const config = await getPushConfig(jsonRequest("http://localhost/api/v1/push", "GET"));
    expect(config.headers.get("cache-control")).toBe("no-store");
    await expect(config.json()).resolves.toEqual({
      public_key: "vapid-public-key",
      subscription_count: 0,
    });
    expect(webpush.generateVAPIDKeys).toHaveBeenCalledTimes(1);

    const endpoint = "https://push.example/subscription/one";
    const created = await subscribePush(jsonRequest("http://localhost/api/v1/push/subscriptions", "POST", {
      endpoint,
      keys,
      user_agent: "Chromium Test/1",
    }));
    expect(created.status).toBe(200);
    expect(created.headers.get("cache-control")).toBe("no-store");
    const createdBody = await created.json() as { id: string; created: boolean };
    expect(createdBody.created).toBe(true);
    expect(createdBody.id).toBeTruthy();

    const duplicate = await subscribePush(jsonRequest("http://localhost/api/v1/push/subscriptions", "POST", {
      endpoint,
      keys,
    }));
    await expect(duplicate.json()).resolves.toMatchObject({ id: createdBody.id, created: false });
    expect(pushSubscriptionCount()).toBe(1);

    const invalid = await subscribePush(jsonRequest("http://localhost/api/v1/push/subscriptions", "POST", {
      endpoint: "not-a-url",
      keys,
    }));
    expect(invalid.status).toBe(400);
    expect(pushSubscriptionCount()).toBe(1);

    const event = {
      type: "run_completed" as const,
      thread_id: "thread-1",
      agent_id: "agent-1",
      status: "done" as const,
      preview: "Done",
      ts: 100,
    };
    const formatted = formatNotificationEvent(event, () => "Jarela");
    await pushEventToSubscribers(event);

    expect(webpush.sendNotification).toHaveBeenCalledTimes(1);
    const [subscription, payload, options] = webpush.sendNotification.mock.calls[0] as unknown as [
      { endpoint: string; keys: { p256dh: string; auth: string } },
      string,
      { vapidDetails?: { publicKey?: string; privateKey?: string } },
    ];
    expect(subscription).toMatchObject({ endpoint, keys });
    expect(JSON.parse(payload)).toMatchObject({
      title: formatted?.title,
      body: formatted?.body,
      tag: formatted?.tag,
      url: formatted?.url,
    });
    expect(options.vapidDetails).toMatchObject({
      publicKey: "vapid-public-key",
      privateKey: "vapid-private-key",
    });

    const silentTask = {
      type: "task_completed" as const,
      task_id: "task-1",
      thread_id: "thread-1",
      agent_id: "agent-1",
      prompt: "check",
      status: "done" as const,
      preview: "quiet",
      silent: true,
      ts: 101,
    };
    webpush.sendNotification.mockClear();
    await pushEventToSubscribers(silentTask);
    expect(webpush.sendNotification).not.toHaveBeenCalled();

    const deleted = await unsubscribePush(
      jsonRequest(`http://localhost/api/v1/push/subscriptions/${createdBody.id}`, "DELETE"),
      { params: Promise.resolve({ id: createdBody.id }) },
    );
    expect(deleted.headers.get("cache-control")).toBe("no-store");
    await expect(deleted.json()).resolves.toEqual({ deleted: true });
    expect(pushSubscriptionCount()).toBe(0);
  });
});
