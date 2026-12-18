import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const stores = vi.hoisted(() => ({
  deletePushSubscription: vi.fn(),
}));

vi.mock("@/lib/stores/push-subscriptions", () => ({
  deletePushSubscription: stores.deletePushSubscription,
}));

const { DELETE } = await import("./route");

function request() {
  return new NextRequest("http://localhost/api/v1/push/subscriptions/sub-1", { method: "DELETE" });
}

beforeEach(() => {
  stores.deletePushSubscription.mockReset();
});

describe("DELETE /api/v1/push/subscriptions/[id]", () => {
  it("awaits route params, deletes the subscription, and returns no-store JSON", async () => {
    let resolveParams = (_value: { id: string }) => {};
    const params = new Promise<{ id: string }>((resolve) => {
      resolveParams = resolve;
    });
    stores.deletePushSubscription.mockReturnValue(true);

    const pending = DELETE(request(), { params });

    expect(stores.deletePushSubscription).not.toHaveBeenCalled();
    resolveParams({ id: "sub-1" });
    const response = await pending;

    expect(stores.deletePushSubscription).toHaveBeenCalledTimes(1);
    expect(stores.deletePushSubscription).toHaveBeenCalledWith("sub-1");
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    await expect(response.json()).resolves.toEqual({ deleted: true });
  });

  it("returns deleted false for an absent subscription (idempotent delete)", async () => {
    stores.deletePushSubscription.mockReturnValue(false);

    const response = await DELETE(request(), { params: Promise.resolve({ id: "missing" }) });

    expect(stores.deletePushSubscription).toHaveBeenCalledWith("missing");
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    await expect(response.json()).resolves.toEqual({ deleted: false });
  });

  it("stays 200 with deleted false on a repeated delete", async () => {
    stores.deletePushSubscription.mockReturnValueOnce(true).mockReturnValueOnce(false);
    const context = { params: Promise.resolve({ id: "sub-1" }) };

    const first = await DELETE(request(), context);
    const second = await DELETE(request(), context);

    expect(first.status).toBe(200);
    await expect(first.json()).resolves.toEqual({ deleted: true });
    expect(second.status).toBe(200);
    expect(second.headers.get("cache-control")).toBe("no-store");
    await expect(second.json()).resolves.toEqual({ deleted: false });
  });
});
