import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const stores = vi.hoisted(() => ({
  savePushSubscription: vi.fn(),
}));

vi.mock("@/lib/stores/push-subscriptions", () => ({
  savePushSubscription: stores.savePushSubscription,
}));

const { POST } = await import("./route");

const endpoint = "https://push.example/subscriptions/abc";
const keys = { p256dh: "p256dh-key", auth: "auth-key" };

function post(body: unknown) {
  return POST(new NextRequest("http://localhost/api/v1/push/subscriptions", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  }));
}

function postRaw(body: string) {
  return POST(new NextRequest("http://localhost/api/v1/push/subscriptions", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body,
  }));
}

const invalidBodies: Array<[string, unknown]> = [
  ["non-url endpoint", { endpoint: "not-a-url", keys }],
  ["missing keys", { endpoint }],
  ["missing p256dh", { endpoint, keys: { auth: "auth-key" } }],
  ["empty p256dh", { endpoint, keys: { p256dh: "", auth: "auth-key" } }],
  ["empty auth", { endpoint, keys: { p256dh: "p256dh-key", auth: "" } }],
  ["overlong endpoint", { endpoint: `https://push.example/${"a".repeat(4097)}`, keys }],
  ["overlong p256dh", { endpoint, keys: { p256dh: "p".repeat(513), auth: "auth-key" } }],
  ["overlong auth", { endpoint, keys: { p256dh: "p256dh-key", auth: "a".repeat(513) } }],
  ["overlong user_agent", { endpoint, keys, user_agent: "u".repeat(301) }],
  ["non-string user_agent", { endpoint, keys, user_agent: 5 }],
  ["unknown top-level field", { endpoint, keys, extra: true }],
  ["unknown keys field", { endpoint, keys: { ...keys, extra: "value" } }],
];

beforeEach(() => {
  stores.savePushSubscription.mockReset();
});

describe("POST /api/v1/push/subscriptions", () => {
  it("saves a new subscription and returns its id with no-store caching", async () => {
    stores.savePushSubscription.mockReturnValue({ id: "sub-1", created: true });

    const response = await post({ endpoint, keys, user_agent: "Chromium Test/1" });

    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    await expect(response.json()).resolves.toEqual({ id: "sub-1", created: true });
    expect(stores.savePushSubscription).toHaveBeenCalledTimes(1);
    expect(stores.savePushSubscription).toHaveBeenCalledWith({
      endpoint,
      keys,
      user_agent: "Chromium Test/1",
    });
  });

  it("reports an updated subscription when the endpoint is already registered", async () => {
    stores.savePushSubscription.mockReturnValue({ id: "sub-1", created: false });

    const response = await post({ endpoint, keys });

    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    await expect(response.json()).resolves.toEqual({ id: "sub-1", created: false });
    expect(stores.savePushSubscription).toHaveBeenCalledWith({
      endpoint,
      keys,
      user_agent: undefined,
    });
  });

  it("rejects malformed JSON without saving", async () => {
    const response = await postRaw("{");

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({ error: "Request body must be valid JSON" });
    expect(stores.savePushSubscription).not.toHaveBeenCalled();
  });

  it.each(invalidBodies)("rejects %s with 400 without saving", async (_label, body) => {
    const response = await post(body);

    expect(response.status).toBe(400);
    const parsed = await response.json() as { error?: unknown };
    expect(typeof parsed.error).toBe("string");
    expect((parsed.error as string).length).toBeGreaterThan(0);
    expect(stores.savePushSubscription).not.toHaveBeenCalled();
  });

  it("returns 400 for a store-level input rejection", async () => {
    stores.savePushSubscription.mockImplementation(() => {
      throw new Error("Push subscription endpoint must use http or https");
    });

    const response = await post({ endpoint: "ftp://push.example/sub", keys });

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({
      error: "Push subscription endpoint must use http or https",
    });
  });

  it("returns 500 without leaking store internals for unexpected failures", async () => {
    stores.savePushSubscription.mockImplementation(() => {
      throw new Error("SQLITE_ERROR: no such table at /private/data/jarela.db");
    });

    const response = await post({ endpoint, keys });

    expect(response.status).toBe(500);
    await expect(response.json()).resolves.toEqual({ error: "Failed to save push subscription" });
  });
});
