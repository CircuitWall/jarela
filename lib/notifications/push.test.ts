import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { formatNotificationEvent } from "@/api/notification-format";
import { publish, publishTransient, type NotificationEvent } from "./bus";

interface StoredSubscription {
  id: string;
  endpoint: string;
  keys: { p256dh: string; auth: string };
  user_agent: string | null;
  created_at: string;
  updated_at: string;
  last_success_at: string | null;
  failure_count: number;
}

interface AgentStub {
  id: string;
  name: string;
  icon: string | null;
}

const subscriptions: StoredSubscription[] = [];
const agentConfigs = new Map<string, AgentStub>();

const webpush = vi.hoisted(() => ({
  generateVAPIDKeys: vi.fn(),
  sendNotification: vi.fn(),
}));

vi.mock("web-push", () => ({ ...webpush }));

const stores = vi.hoisted(() => ({
  listPushSubscriptions: vi.fn(),
  deletePushSubscription: vi.fn(),
  markPushSubscriptionDelivered: vi.fn(),
  markPushSubscriptionFailed: vi.fn(),
}));

vi.mock("@/lib/stores/push-subscriptions", () => ({ ...stores }));

const vapid = vi.hoisted(() => ({
  keys: null as { public_key: string; private_key: string } | null,
  getPushVapidKeys: vi.fn(),
  savePushVapidKeys: vi.fn(),
}));

vi.mock("@/lib/stores/push-vapid", () => ({
  getPushVapidKeys: vapid.getPushVapidKeys,
  savePushVapidKeys: vapid.savePushVapidKeys,
}));

const agentStore = vi.hoisted(() => ({
  getAgentConfig: vi.fn(),
}));

vi.mock("@/lib/stores/agent-configs", () => ({
  getAgentConfig: agentStore.getAgentConfig,
}));

const settingsStore = vi.hoisted(() => ({
  getNotificationSettings: vi.fn(),
}));

vi.mock("@/lib/stores/app-settings", () => ({
  getNotificationSettings: settingsStore.getNotificationSettings,
}));

vi.mock("@/lib/env/app-config", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/env/app-config")>();
  return { ...actual, getAppName: () => "Jarela" };
});

const { getPushPublicKey, pushEventToSubscribers, startPushNotifications } = await import("./push");

function makeSubscription(id: string, endpoint = `https://push.example/${id}`): StoredSubscription {
  return {
    id,
    endpoint,
    keys: { p256dh: `p256dh-${id}`, auth: `auth-${id}` },
    user_agent: "Test/1",
    created_at: "2026-01-01T00:00:00.000Z",
    updated_at: "2026-01-01T00:00:00.000Z",
    last_success_at: null,
    failure_count: 0,
  };
}

interface RunOverrides {
  thread_id?: string;
  agent_id?: string | null;
  status?: "done" | "error";
  preview?: string;
  ts?: number;
}

function runCompleted(overrides: RunOverrides = {}): NotificationEvent {
  return {
    type: "run_completed",
    thread_id: "thread-1",
    agent_id: "agent-1",
    status: "done",
    preview: "Ready",
    ts: 1,
    ...overrides,
  };
}

interface TaskOverrides {
  task_id?: string;
  agent_id?: string;
  prompt?: string;
  thread_id?: string;
  status?: "done" | "error" | "skipped" | "expired" | "cancelled";
  preview?: string;
  error?: string;
  silent?: boolean;
  ts?: number;
}

function taskCompleted(overrides: TaskOverrides = {}): NotificationEvent {
  return {
    type: "task_completed",
    task_id: "task-1",
    agent_id: "agent-1",
    prompt: "check",
    thread_id: "thread-2",
    status: "done",
    preview: "Task done",
    ts: 2,
    ...overrides,
  };
}

const healthAlert: NotificationEvent = {
  type: "health_alert",
  probe: "atlassian",
  label: "Atlassian",
  category: "integration",
  status: "error",
  error: "probe failed",
  ts: 9,
};

const bridgeMessage: NotificationEvent = {
  type: "bridge_message_received",
  bridge_id: "b1",
  remote_jid: "group-1",
  push_name: "Alice",
  is_group: true,
  thread_id: "t1",
  agent_id: "agent-1",
  preview: "On my way",
  ts: 3,
};

let activeCleanup: (() => void) | null = null;

beforeEach(() => {
  delete (globalThis as Record<string, unknown>)["__jarela_push_notifications"];
  subscriptions.length = 0;
  agentConfigs.clear();

  webpush.generateVAPIDKeys.mockReset();
  webpush.generateVAPIDKeys.mockReturnValue({
    publicKey: "generated-public-key",
    privateKey: "generated-private-key",
  });
  webpush.sendNotification.mockReset();
  webpush.sendNotification.mockResolvedValue({ statusCode: 201, body: "", headers: {} });

  stores.listPushSubscriptions.mockReset();
  stores.listPushSubscriptions.mockImplementation(() => subscriptions);
  stores.deletePushSubscription.mockReset();
  stores.deletePushSubscription.mockReturnValue(true);
  stores.markPushSubscriptionDelivered.mockReset();
  stores.markPushSubscriptionFailed.mockReset();

  vapid.keys = { public_key: "stored-public-key", private_key: "stored-private-key" };
  vapid.getPushVapidKeys.mockReset();
  vapid.getPushVapidKeys.mockImplementation(() => vapid.keys);
  vapid.savePushVapidKeys.mockReset();
  vapid.savePushVapidKeys.mockImplementation((keys: { public_key: string; private_key: string }) => {
    vapid.keys = keys;
  });

  agentStore.getAgentConfig.mockReset();
  agentStore.getAgentConfig.mockImplementation((id: string) => agentConfigs.get(id) ?? null);

  settingsStore.getNotificationSettings.mockReset();
  settingsStore.getNotificationSettings.mockReturnValue({
    quiet_hours: { enabled: false, start: "22:00", end: "08:00" },
  });
});

afterEach(() => {
  activeCleanup?.();
  activeCleanup = null;
  vi.useRealTimers();
  vi.restoreAllMocks();
  delete (globalThis as Record<string, unknown>)["__jarela_push_notifications"];
});

describe("getPushPublicKey", () => {
  it("reuses a stored VAPID keypair without generating or saving", () => {
    expect(getPushPublicKey()).toBe("stored-public-key");
    expect(webpush.generateVAPIDKeys).not.toHaveBeenCalled();
    expect(vapid.savePushVapidKeys).not.toHaveBeenCalled();
  });

  it("generates and saves a keypair on first use, then reuses it", () => {
    vapid.keys = null;

    expect(getPushPublicKey()).toBe("generated-public-key");
    expect(webpush.generateVAPIDKeys).toHaveBeenCalledTimes(1);
    expect(vapid.savePushVapidKeys).toHaveBeenCalledTimes(1);
    expect(vapid.savePushVapidKeys).toHaveBeenCalledWith({
      public_key: "generated-public-key",
      private_key: "generated-private-key",
    });

    expect(getPushPublicKey()).toBe("generated-public-key");
    expect(webpush.generateVAPIDKeys).toHaveBeenCalledTimes(1);
    expect(vapid.savePushVapidKeys).toHaveBeenCalledTimes(1);
  });

  it("propagates key persistence failures", () => {
    vapid.keys = null;
    vapid.savePushVapidKeys.mockImplementation(() => {
      throw new Error("disk full");
    });

    expect(() => getPushPublicKey()).toThrow("disk full");
  });
});

describe("pushEventToSubscribers formatting", () => {
  it("sends the shared formatter output in the service-worker payload shape", async () => {
    subscriptions.push(makeSubscription("sub-1", "https://push.example/one"));
    agentConfigs.set("agent-1", { id: "agent-1", name: "Postman", icon: "/postman.png" });
    const event = runCompleted();
    const expected = formatNotificationEvent(event, () => "Postman");
    expect(expected).not.toBeNull();

    const summary = await pushEventToSubscribers(event);

    expect(summary).toEqual({ sent: 1, removed: 0, failed: 0 });
    expect(webpush.sendNotification).toHaveBeenCalledTimes(1);
    const [subscriptionArg, payloadArg, optionsArg] = webpush.sendNotification.mock.calls[0];
    expect(subscriptionArg).toEqual({
      endpoint: "https://push.example/one",
      keys: { p256dh: "p256dh-sub-1", auth: "auth-sub-1" },
    });
    expect(JSON.parse(payloadArg as string)).toEqual({
      title: expected!.title,
      body: expected!.body,
      tag: expected!.tag,
      icon: "/postman.png",
      url: expected!.url,
      agentId: expected!.agentId,
      threadId: expected!.threadId,
    });
    expect(optionsArg).toEqual({
      vapidDetails: {
        subject: "https://github.com/CircuitWall/jarela",
        publicKey: "stored-public-key",
        privateKey: "stored-private-key",
      },
      TTL: 3600,
      urgency: "normal",
    });
    expect(stores.markPushSubscriptionDelivered).toHaveBeenCalledWith("sub-1");
    expect(stores.markPushSubscriptionFailed).not.toHaveBeenCalled();
    expect(stores.deletePushSubscription).not.toHaveBeenCalled();
  });

  it("keeps task and bridge payloads in parity with the shared formatter", async () => {
    subscriptions.push(makeSubscription("sub-1"));
    agentConfigs.set("agent-1", { id: "agent-1", name: "Postman", icon: null });
    const events: NotificationEvent[] = [
      taskCompleted({ status: "error", error: "boom", silent: true }),
      bridgeMessage,
    ];

    for (const event of events) {
      webpush.sendNotification.mockClear();
      const expected = formatNotificationEvent(event, () => "Postman");
      expect(expected).not.toBeNull();

      const summary = await pushEventToSubscribers(event);

      expect(summary.sent).toBe(1);
      const payload = JSON.parse(webpush.sendNotification.mock.calls[0][1] as string);
      expect(payload).toEqual({
        title: expected!.title,
        body: expected!.body,
        tag: expected!.tag,
        icon: "/icon-192.png",
        url: expected!.url,
        agentId: expected!.agentId,
        threadId: expected!.threadId,
      });
    }
  });

  it("falls back to the app name and default icon when the agent is unknown", async () => {
    subscriptions.push(makeSubscription("sub-1"));
    const event = runCompleted({ agent_id: "missing-agent" });

    await pushEventToSubscribers(event);

    const payload = JSON.parse(webpush.sendNotification.mock.calls[0][1] as string);
    expect(payload.title).toBe("Jarela replied");
    expect(payload.icon).toBe("/icon-192.png");
    expect(payload.agentId).toBe("missing-agent");
    expect(payload.url).toBe("/?agent=missing-agent&thread=thread-1");
  });

  it("uses the app name when the event has no agent id", async () => {
    subscriptions.push(makeSubscription("sub-1"));
    const event = runCompleted({ agent_id: null });

    await pushEventToSubscribers(event);

    expect(agentStore.getAgentConfig).not.toHaveBeenCalled();
    const payload = JSON.parse(webpush.sendNotification.mock.calls[0][1] as string);
    expect(payload.title).toBe("Jarela replied");
    expect(payload.agentId).toBeNull();
  });

  it("replaces uploaded data-URL agent icons so the push payload stays under the size limit", async () => {
    subscriptions.push(makeSubscription("sub-1"));
    agentConfigs.set("agent-1", {
      id: "agent-1",
      name: "Bridge Listener",
      icon: `data:image/png;base64,${"A".repeat(2_000_000)}`,
    });

    const summary = await pushEventToSubscribers(runCompleted());

    expect(summary).toEqual({ sent: 1, removed: 0, failed: 0 });
    const payloadText = webpush.sendNotification.mock.calls[0][1] as string;
    const payload = JSON.parse(payloadText);
    expect(payload.icon).toBe("/icon-192.png");
    expect(new TextEncoder().encode(payloadText).byteLength).toBeLessThanOrEqual(3800);
  });

  it("keeps same-origin icon paths and rejects data-URL, cross-origin, and malformed icons", async () => {
    subscriptions.push(makeSubscription("sub-1"));
    const cases: Array<[string, string]> = [
      ["data:image/svg+xml;utf8,<svg xmlns='http://www.w3.org/2000/svg'/>", "/icon-192.png"],
      ["/postman.png", "/postman.png"],
      ["icons/postman.png", "/icons/postman.png"],
      ["/\\evil.example/x.png", "/icon-192.png"],
      ["//evil.example/x.png", "/icon-192.png"],
      ["https://evil.example/x.png", "/icon-192.png"],
      ["https://", "/icon-192.png"],
    ];

    for (const [icon, expected] of cases) {
      webpush.sendNotification.mockClear();
      agentConfigs.set("agent-1", { id: "agent-1", name: "Postman", icon });
      await pushEventToSubscribers(runCompleted());
      expect(JSON.parse(webpush.sendNotification.mock.calls[0][1] as string).icon).toBe(expected);
    }
  });

  it("mirrors the service worker's trim-then-UTF-16 clamping", async () => {
    subscriptions.push(makeSubscription("sub-1"));
    agentConfigs.set("agent-1", {
      id: "agent-1",
      name: "A".repeat(159) + "😀 extra",
      icon: null,
    });

    await pushEventToSubscribers(runCompleted());
    let payload = JSON.parse(webpush.sendNotification.mock.calls[0][1] as string);
    expect(payload.title).toBe("A".repeat(159));
    expect(payload.title.length).toBeLessThanOrEqual(160);

    webpush.sendNotification.mockClear();
    agentConfigs.set("agent-1", { id: "agent-1", name: "Postman", icon: null });
    const event: NotificationEvent = {
      type: "bridge_message_received",
      bridge_id: "b1",
      remote_jid: "j1",
      push_name: " ".repeat(200) + "Alice",
      is_group: false,
      thread_id: "t1",
      agent_id: "agent-1",
      preview: "hi",
      ts: 5,
    };
    await pushEventToSubscribers(event);
    payload = JSON.parse(webpush.sendNotification.mock.calls[0][1] as string);
    expect(payload.title.startsWith("Alice")).toBe(true);
  });

  it("clamps oversized fixed fields instead of dropping the notification", async () => {
    subscriptions.push(makeSubscription("sub-1"));
    const longId = "a".repeat(1840);
    const summary = await pushEventToSubscribers(
      taskCompleted({ agent_id: longId, thread_id: "t".repeat(600), status: "error", error: "boom", silent: true }),
    );

    expect(summary).toEqual({ sent: 1, removed: 0, failed: 0 });
    const payloadText = webpush.sendNotification.mock.calls[0][1] as string;
    expect(new TextEncoder().encode(payloadText).byteLength).toBeLessThanOrEqual(3800);
    const payload = JSON.parse(payloadText);
    expect(payload.agentId).toBe("a".repeat(200));
    expect(payload.threadId).toBe("t".repeat(200));
    expect(payload.url.length).toBeLessThanOrEqual(512);
  });

  it("truncates oversized notification fields to the Web Push payload budget", async () => {
    subscriptions.push(makeSubscription("sub-1"));
    const agentId = "漢".repeat(220);
    const threadId = "文".repeat(250);
    agentConfigs.set(agentId, { id: agentId, name: "名".repeat(200), icon: null });
    const event: NotificationEvent = {
      type: "bridge_message_received",
      bridge_id: "桥".repeat(400),
      remote_jid: "链".repeat(400),
      push_name: "发".repeat(400),
      is_group: true,
      thread_id: threadId,
      agent_id: agentId,
      preview: "预".repeat(2000),
      ts: 4,
    };

    const summary = await pushEventToSubscribers(event);

    expect(summary).toEqual({ sent: 1, removed: 0, failed: 0 });
    const payloadText = webpush.sendNotification.mock.calls[0][1] as string;
    expect(new TextEncoder().encode(payloadText).byteLength).toBeLessThanOrEqual(3800);
    const payload = JSON.parse(payloadText);
    expect(payload.title.length).toBeLessThanOrEqual(160);
    expect(payload.body.length).toBeLessThanOrEqual(600);
    expect(payload.tag.length).toBeLessThanOrEqual(200);
    expect(payload.body.length).toBeLessThan(600);
  });
});

describe("pushEventToSubscribers eligibility", () => {
  const ineligibleCases: Array<[string, NotificationEvent]> = [
    ["a silent completed task", taskCompleted({ status: "done", silent: true })],
    ["a skipped task", taskCompleted({ status: "skipped", silent: true })],
    ["a health alert", healthAlert],
  ];

  it.each(ineligibleCases)("skips %s without sending", async (_label, event) => {
    subscriptions.push(makeSubscription("sub-1"));
    agentConfigs.set("agent-1", { id: "agent-1", name: "Postman", icon: null });

    const summary = await pushEventToSubscribers(event);

    expect(summary).toEqual({ sent: 0, removed: 0, failed: 0, skipped: true });
    expect(webpush.sendNotification).not.toHaveBeenCalled();
    expect(stores.listPushSubscriptions).not.toHaveBeenCalled();
  });

  it("sends a silent task error because errors always notify", async () => {
    subscriptions.push(makeSubscription("sub-1"));
    agentConfigs.set("agent-1", { id: "agent-1", name: "Postman", icon: null });

    const summary = await pushEventToSubscribers(
      taskCompleted({ status: "error", error: "boom", silent: true }),
    );

    expect(summary).toEqual({ sent: 1, removed: 0, failed: 0 });
    expect(webpush.sendNotification).toHaveBeenCalledTimes(1);
  });

  it("skips an eligible event when there are no subscriptions", async () => {
    agentConfigs.set("agent-1", { id: "agent-1", name: "Postman", icon: null });

    const summary = await pushEventToSubscribers(runCompleted());

    expect(summary).toEqual({ sent: 0, removed: 0, failed: 0, skipped: true });
    expect(stores.listPushSubscriptions).toHaveBeenCalledTimes(1);
    expect(webpush.sendNotification).not.toHaveBeenCalled();
  });
});

describe("pushEventToSubscribers quiet hours", () => {
  beforeEach(() => {
    subscriptions.push(makeSubscription("sub-1"));
    agentConfigs.set("agent-1", { id: "agent-1", name: "Postman", icon: null });
  });

  function pinLocalTime(hours: number, minutes: number): void {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(2026, 11, 27, hours, minutes, 0, 0));
  }

  function enableQuietHours(): void {
    settingsStore.getNotificationSettings.mockReturnValue({
      quiet_hours: { enabled: true, start: "22:00", end: "08:00" },
    });
  }

  const pushableCases: Array<[string, NotificationEvent]> = [
    ["run_completed", runCompleted()],
    ["task_completed", taskCompleted()],
    ["bridge_message_received", bridgeMessage],
  ];

  it.each(pushableCases)(
    "skips %s while universal quiet hours are active",
    async (_label, event) => {
      enableQuietHours();
      pinLocalTime(23, 30);

      const summary = await pushEventToSubscribers(event);

      expect(summary).toEqual({ sent: 0, removed: 0, failed: 0, skipped: true });
      expect(webpush.sendNotification).not.toHaveBeenCalled();
      expect(stores.listPushSubscriptions).not.toHaveBeenCalled();
    },
  );

  it("suppresses inside a quiet window that wraps past midnight", async () => {
    enableQuietHours();
    pinLocalTime(6, 15);

    const summary = await pushEventToSubscribers(runCompleted());

    expect(summary).toEqual({ sent: 0, removed: 0, failed: 0, skipped: true });
    expect(webpush.sendNotification).not.toHaveBeenCalled();
  });

  it("sends while quiet hours are disabled even inside the window", async () => {
    settingsStore.getNotificationSettings.mockReturnValue({
      quiet_hours: { enabled: false, start: "22:00", end: "08:00" },
    });
    pinLocalTime(23, 30);

    const summary = await pushEventToSubscribers(runCompleted());

    expect(summary).toEqual({ sent: 1, removed: 0, failed: 0 });
    expect(webpush.sendNotification).toHaveBeenCalledTimes(1);
  });

  it("sends outside the enabled quiet-hours window", async () => {
    enableQuietHours();
    pinLocalTime(12, 0);

    const summary = await pushEventToSubscribers(runCompleted());

    expect(summary).toEqual({ sent: 1, removed: 0, failed: 0 });
    expect(webpush.sendNotification).toHaveBeenCalledTimes(1);
  });

  it("treats the quiet-hours boundaries as start-inclusive and end-exclusive", async () => {
    enableQuietHours();

    pinLocalTime(22, 0);
    expect(await pushEventToSubscribers(runCompleted())).toEqual({
      sent: 0,
      removed: 0,
      failed: 0,
      skipped: true,
    });

    vi.setSystemTime(new Date(2026, 11, 27, 8, 0, 0, 0));
    expect(await pushEventToSubscribers(runCompleted())).toEqual({
      sent: 1,
      removed: 0,
      failed: 0,
    });
  });

  it("does not queue pushes suppressed during quiet hours", async () => {
    enableQuietHours();
    pinLocalTime(23, 30);

    expect(await pushEventToSubscribers(runCompleted())).toEqual({
      sent: 0,
      removed: 0,
      failed: 0,
      skipped: true,
    });

    vi.setSystemTime(new Date(2026, 11, 28, 9, 0, 0, 0));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(webpush.sendNotification).not.toHaveBeenCalled();

    const summary = await pushEventToSubscribers(runCompleted({ preview: "fresh" }));
    expect(summary).toEqual({ sent: 1, removed: 0, failed: 0 });
    expect(webpush.sendNotification).toHaveBeenCalledTimes(1);
    const payload = JSON.parse(webpush.sendNotification.mock.calls[0][1] as string) as { body?: string };
    expect(payload.body).toContain("fresh");
  });

  it("fails open and sends when notification settings cannot be read", async () => {
    enableQuietHours();
    pinLocalTime(23, 30);
    settingsStore.getNotificationSettings.mockImplementation(() => {
      throw new Error("settings storage unavailable");
    });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);

    const summary = await pushEventToSubscribers(
      runCompleted({ preview: "payload-secret-preview" }),
    );

    expect(summary).toEqual({ sent: 1, removed: 0, failed: 0 });
    expect(webpush.sendNotification).toHaveBeenCalledTimes(1);
    const logged = warn.mock.calls.flat().map(String).join("\n");
    expect(logged).toContain("notification settings unavailable");
    expect(logged).not.toContain("settings storage unavailable");
    expect(logged).not.toContain("payload-secret-preview");
  });

  it("applies the quiet-hours gate to bus listener deliveries", async () => {
    enableQuietHours();
    pinLocalTime(23, 30);
    activeCleanup = startPushNotifications();

    publish(runCompleted());

    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(webpush.sendNotification).not.toHaveBeenCalled();
    expect(stores.listPushSubscriptions).not.toHaveBeenCalled();
  });
});

describe("pushEventToSubscribers delivery outcomes", () => {
  beforeEach(() => {
    agentConfigs.set("agent-1", { id: "agent-1", name: "Postman", icon: null });
  });

  it("removes subscriptions the push service reports as gone (404/410)", async () => {
    subscriptions.push(
      makeSubscription("gone-404"),
      makeSubscription("gone-410"),
      makeSubscription("ok"),
    );
    webpush.sendNotification.mockImplementation(async (subscription: { endpoint: string }) => {
      if (subscription.endpoint.endsWith("/gone-404")) {
        throw Object.assign(new Error("not found"), { statusCode: 404 });
      }
      if (subscription.endpoint.endsWith("/gone-410")) {
        throw Object.assign(new Error("gone"), { statusCode: 410 });
      }
      return { statusCode: 201, body: "", headers: {} };
    });
    vi.spyOn(console, "warn").mockImplementation(() => undefined);

    const summary = await pushEventToSubscribers(runCompleted());

    expect(summary).toEqual({ sent: 1, removed: 2, failed: 0 });
    expect(stores.deletePushSubscription).toHaveBeenCalledWith("gone-404");
    expect(stores.deletePushSubscription).toHaveBeenCalledWith("gone-410");
    expect(stores.markPushSubscriptionFailed).not.toHaveBeenCalled();
    expect(stores.markPushSubscriptionDelivered).toHaveBeenCalledWith("ok");
  });

  it("marks other failures and keeps the subscription without blocking others", async () => {
    subscriptions.push(
      makeSubscription("server-error", "https://push.example/server-error?token=endpoint-secret"),
      makeSubscription("ok"),
    );
    webpush.sendNotification.mockImplementation(async (subscription: { endpoint: string }) => {
      if (subscription.endpoint.includes("server-error")) {
        throw Object.assign(new Error("server error"), { statusCode: 500 });
      }
      return { statusCode: 201, body: "", headers: {} };
    });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);

    const summary = await pushEventToSubscribers(
      runCompleted({ preview: "payload-secret-preview" }),
    );

    expect(summary).toEqual({ sent: 1, removed: 0, failed: 1 });
    expect(stores.markPushSubscriptionFailed).toHaveBeenCalledWith("server-error");
    expect(stores.markPushSubscriptionDelivered).toHaveBeenCalledWith("ok");
    expect(stores.deletePushSubscription).not.toHaveBeenCalled();

    const logged = warn.mock.calls.flat().map(String).join("\n");
    expect(logged).toContain("id=server-error");
    expect(logged).toContain("status=500");
    expect(logged).toContain("provider=web-push");
    expect(logged).not.toContain("https://push.example/server-error");
    expect(logged).not.toContain("endpoint-secret");
    expect(logged).not.toContain("p256dh-server-error");
    expect(logged).not.toContain("auth-server-error");
    expect(logged).not.toContain("payload-secret-preview");
    expect(logged).not.toContain("stored-private-key");
  });

  it("records failures without a status code and keeps the subscription", async () => {
    subscriptions.push(makeSubscription("network-fail"));
    webpush.sendNotification.mockRejectedValue(new Error("socket hang up"));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);

    const summary = await pushEventToSubscribers(runCompleted());

    expect(summary).toEqual({ sent: 0, removed: 0, failed: 1 });
    expect(stores.markPushSubscriptionFailed).toHaveBeenCalledWith("network-fail");
    expect(stores.deletePushSubscription).not.toHaveBeenCalled();
    const logged = warn.mock.calls.flat().map(String).join("\n");
    expect(logged).toContain("status=unknown");
    expect(logged).not.toContain("socket hang up");
  });

  it("bounds concurrent sends to 4", async () => {
    for (let index = 0; index < 10; index += 1) {
      subscriptions.push(makeSubscription(`sub-${index}`));
    }
    let inFlight = 0;
    let maxInFlight = 0;
    webpush.sendNotification.mockImplementation(async () => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 5));
      inFlight -= 1;
      return { statusCode: 201, body: "", headers: {} };
    });

    const summary = await pushEventToSubscribers(runCompleted());

    expect(summary).toEqual({ sent: 10, removed: 0, failed: 0 });
    expect(maxInFlight).toBeLessThanOrEqual(4);
    expect(maxInFlight).toBeGreaterThan(1);
    expect(stores.markPushSubscriptionDelivered).toHaveBeenCalledTimes(10);
  });

  it("generates missing VAPID keys before delivery", async () => {
    subscriptions.push(makeSubscription("sub-1"));
    vapid.keys = null;

    const summary = await pushEventToSubscribers(runCompleted());

    expect(summary).toEqual({ sent: 1, removed: 0, failed: 0 });
    expect(webpush.generateVAPIDKeys).toHaveBeenCalledTimes(1);
    expect(vapid.savePushVapidKeys).toHaveBeenCalledTimes(1);
    expect(webpush.sendNotification).toHaveBeenCalledTimes(1);
    const options = webpush.sendNotification.mock.calls[0][2] as {
      vapidDetails?: { publicKey?: string; privateKey?: string };
    };
    expect(options.vapidDetails).toMatchObject({
      publicKey: "generated-public-key",
      privateKey: "generated-private-key",
    });
  });

  it("never throws when the subscription store fails", async () => {
    subscriptions.push(makeSubscription("sub-1"));
    stores.listPushSubscriptions.mockImplementation(() => {
      throw new Error("db down");
    });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);

    await expect(pushEventToSubscribers(runCompleted())).resolves.toEqual({
      sent: 0,
      removed: 0,
      failed: 0,
      skipped: true,
    });
    expect(webpush.sendNotification).not.toHaveBeenCalled();
    expect(warn.mock.calls.flat().map(String).join("\n")).not.toContain("db down");
  });

  it("never throws when VAPID key persistence fails", async () => {
    subscriptions.push(makeSubscription("sub-1"));
    vapid.keys = null;
    vapid.savePushVapidKeys.mockImplementation(() => {
      throw new Error("disk full");
    });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);

    await expect(pushEventToSubscribers(runCompleted())).resolves.toEqual({
      sent: 0,
      removed: 0,
      failed: 0,
      skipped: true,
    });
    expect(webpush.sendNotification).not.toHaveBeenCalled();
    expect(warn.mock.calls.flat().map(String).join("\n")).not.toContain("disk full");
  });
});

describe("startPushNotifications", () => {
  beforeEach(() => {
    subscriptions.push(makeSubscription("sub-1"));
    agentConfigs.set("agent-1", { id: "agent-1", name: "Postman", icon: null });
  });

  it("forwards eligible events from the bus asynchronously", async () => {
    activeCleanup = startPushNotifications();

    publish(runCompleted({ preview: "first" }));
    await vi.waitFor(() => expect(webpush.sendNotification).toHaveBeenCalledTimes(1));
    const firstPayload = JSON.parse(webpush.sendNotification.mock.calls[0][1] as string);
    expect(firstPayload.body).toBe("first");

    publish(taskCompleted({ status: "error", error: "boom", silent: true }));
    await vi.waitFor(() => expect(webpush.sendNotification).toHaveBeenCalledTimes(2));
  });

  it("ignores transient activity and ineligible events", async () => {
    activeCleanup = startPushNotifications();

    publishTransient({ type: "activity_update", active_runs: 3 });
    publish(taskCompleted({ silent: true }));
    publish(taskCompleted({ status: "skipped" }));
    publish(healthAlert);
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(webpush.sendNotification).not.toHaveBeenCalled();
    expect(stores.listPushSubscriptions).not.toHaveBeenCalled();
  });

  it("is idempotent across repeated starts and unsubscribes on cleanup", async () => {
    const stopFirst = startPushNotifications();
    const stopSecond = startPushNotifications();
    activeCleanup = stopFirst;

    publish(runCompleted({ preview: "one" }));
    await vi.waitFor(() => expect(webpush.sendNotification).toHaveBeenCalledTimes(1));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(webpush.sendNotification).toHaveBeenCalledTimes(1);

    stopSecond();
    activeCleanup = null;
    publish(runCompleted({ preview: "two" }));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(webpush.sendNotification).toHaveBeenCalledTimes(1);

    const stopAgain = startPushNotifications();
    activeCleanup = stopAgain;
    publish(runCompleted({ preview: "three" }));
    await vi.waitFor(() => expect(webpush.sendNotification).toHaveBeenCalledTimes(2));
    const payload = JSON.parse(webpush.sendNotification.mock.calls[1][1] as string);
    expect(payload.body).toBe("three");

    activeCleanup = null;
    stopAgain();
  });

  it("ignores a stale cleanup after a newer subscription starts", async () => {
    const first = startPushNotifications();
    first();
    const second = startPushNotifications();
    activeCleanup = second;

    first();
    publish(runCompleted());
    await vi.waitFor(() => expect(webpush.sendNotification).toHaveBeenCalledTimes(1));
  });
});
