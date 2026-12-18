import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const notifications = vi.hoisted(() => ({
  getPushPublicKey: vi.fn(),
}));

vi.mock("@/lib/notifications/push", () => ({
  getPushPublicKey: notifications.getPushPublicKey,
}));

const stores = vi.hoisted(() => ({
  pushSubscriptionCount: vi.fn(),
}));

vi.mock("@/lib/stores/push-subscriptions", () => ({
  pushSubscriptionCount: stores.pushSubscriptionCount,
}));

const { GET } = await import("./route");

function getConfig() {
  return GET(new NextRequest("http://localhost/api/v1/push"));
}

beforeEach(() => {
  notifications.getPushPublicKey.mockReset();
  stores.pushSubscriptionCount.mockReset();
});

describe("GET /api/v1/push", () => {
  it("returns the VAPID public key and subscription count with no-store caching", async () => {
    notifications.getPushPublicKey.mockReturnValue("vapid-public-test-key");
    stores.pushSubscriptionCount.mockReturnValue(2);

    const response = await getConfig();

    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    await expect(response.json()).resolves.toEqual({
      public_key: "vapid-public-test-key",
      subscription_count: 2,
    });
    expect(notifications.getPushPublicKey).toHaveBeenCalledTimes(1);
    expect(stores.pushSubscriptionCount).toHaveBeenCalledTimes(1);
  });
});
