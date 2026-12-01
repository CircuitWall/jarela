import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import type { WebhookDeliveryResult } from "@/lib/bridges/types";

const mocks = vi.hoisted(() => ({
  getBridge: vi.fn(),
  deliverInboundWebhook: vi.fn(),
}));

vi.mock("@/lib/stores/bridges", () => ({ getBridge: mocks.getBridge }));
vi.mock("@/lib/bridges/runtime", () => ({ deliverInboundWebhook: mocks.deliverInboundWebhook }));

import { POST } from "./route";

const URL = "http://localhost/api/v1/bridges/bridge/webhook";
const context = () => ({ params: Promise.resolve({ id: "bridge" }) });

interface RequestOptions {
  contentType?: string | null;
  idempotencyKey?: string;
  contentLength?: string;
  replyUrl?: string;
  replyToken?: string;
  deviceName?: string;
  raw?: string;
  body?: unknown;
}

function request(options: RequestOptions = {}): NextRequest {
  const headers = new Headers();
  if (options.contentType !== null) {
    headers.set("content-type", options.contentType ?? "application/json");
  }
  if (options.idempotencyKey !== undefined) headers.set("idempotency-key", options.idempotencyKey);
  if (options.contentLength !== undefined) headers.set("content-length", options.contentLength);
  if (options.replyUrl !== undefined) headers.set("x-jarela-reply-url", options.replyUrl);
  if (options.replyToken !== undefined) headers.set("x-jarela-reply-token", options.replyToken);
  if (options.deviceName !== undefined) headers.set("x-jarela-device-name", options.deviceName);
  const payload = options.raw ?? (options.body === undefined ? undefined : JSON.stringify(options.body));
  return new NextRequest(URL, { method: "POST", headers, body: payload });
}

const enabledBridge = { id: "bridge", kind: "webhook", enabled: 1 };

function accepted(overrides: Partial<WebhookDeliveryResult> = {}): WebhookDeliveryResult {
  return { accepted: true, duplicate: false, routed: true, ...overrides };
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.getBridge.mockReturnValue(enabledBridge);
  mocks.deliverInboundWebhook.mockResolvedValue(accepted());
});

describe("bridge resolution", () => {
  it.each([
    ["unknown", null],
    ["wrong kind", { id: "bridge", kind: "whatsapp", enabled: 1 }],
    ["disabled", { id: "bridge", kind: "webhook", enabled: 0 }],
  ])("returns 404 for an %s bridge without revealing why", async (_label, row) => {
    mocks.getBridge.mockReturnValue(row);
    const response = await POST(request({ body: { type: "build.finished", data: {} } }), context());
    expect(response.status).toBe(404);
    await expect(response.json()).resolves.toEqual({ error: "bridge not found" });
    expect(mocks.deliverInboundWebhook).not.toHaveBeenCalled();
  });
});

describe("transport validation", () => {
  it("rejects a non-JSON content type with 415", async () => {
    const response = await POST(
      request({ contentType: "text/plain", body: { type: "build.finished", data: {} } }),
      context(),
    );
    expect(response.status).toBe(415);
    await expect(response.json()).resolves.toEqual({ error: "content-type must be application/json" });
    expect(mocks.deliverInboundWebhook).not.toHaveBeenCalled();
  });

  it("accepts a JSON content type with parameters", async () => {
    const response = await POST(
      request({
        contentType: "application/json; charset=utf-8",
        body: { type: "build.finished", data: {} },
      }),
      context(),
    );
    expect(response.status).toBe(202);
  });

  it("rejects a body over 64 KiB with 413", async () => {
    const raw = JSON.stringify({
      type: "build.finished",
      data: { blob: "a".repeat(65 * 1024) },
    });
    const response = await POST(request({ raw }), context());
    expect(response.status).toBe(413);
    await expect(response.json()).resolves.toEqual({ error: "request body exceeds 64 KiB" });
    expect(mocks.deliverInboundWebhook).not.toHaveBeenCalled();
  });

  it("rejects a declared content-length over 64 KiB with 413 before reading the body", async () => {
    const response = await POST(
      request({
        body: { type: "build.finished", data: {} },
        contentLength: String(64 * 1024 + 1),
      }),
      context(),
    );
    expect(response.status).toBe(413);
    await expect(response.json()).resolves.toEqual({ error: "request body exceeds 64 KiB" });
    expect(mocks.deliverInboundWebhook).not.toHaveBeenCalled();
  });

  it("rejects malformed JSON with 400", async () => {
    const response = await POST(request({ raw: "{ not json" }), context());
    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({ error: "body must be valid JSON" });
    expect(mocks.deliverInboundWebhook).not.toHaveBeenCalled();
  });
});

describe("schema validation", () => {
  it.each([
    ["unknown top-level field", { type: "build.finished", data: {}, extra: true }],
    ["type slug with uppercase and spaces", { type: "Build Finished", data: {} }],
    ["empty type", { type: "", data: {} }],
    ["type longer than 120 characters", { type: `a${"b".repeat(120)}`, data: {} }],
    ["non-object data", { type: "build.finished", data: "text" }],
    ["unsupported role", { type: "build.finished", data: {}, role: "agent" }],
    ["empty id", { type: "build.finished", data: {}, id: "" }],
    ["id longer than 200 characters", { type: "build.finished", data: {}, id: "i".repeat(201) }],
  ])("rejects %s with 400 and the first issue message", async (_label, body) => {
    const response = await POST(request({ body }), context());
    expect(response.status).toBe(400);
    const payload = (await response.json()) as { error: string };
    expect(typeof payload.error).toBe("string");
    expect(payload.error.length).toBeGreaterThan(0);
    expect(mocks.deliverInboundWebhook).not.toHaveBeenCalled();
  });

  it("rejects a serialized data payload over 32 KiB with 400", async () => {
    const response = await POST(
      request({ body: { type: "build.finished", data: { blob: "a".repeat(33 * 1024) } } }),
      context(),
    );
    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({ error: "data payload exceeds 32 KiB" });
    expect(mocks.deliverInboundWebhook).not.toHaveBeenCalled();
  });

  it("rejects an Idempotency-Key longer than 200 characters with 400", async () => {
    const response = await POST(
      request({
        idempotencyKey: "k".repeat(201),
        body: { type: "build.finished", data: {} },
      }),
      context(),
    );
    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({
      error: "Idempotency-Key must be at most 200 characters",
    });
    expect(mocks.deliverInboundWebhook).not.toHaveBeenCalled();
  });
});

describe("delivery", () => {
  it("returns 202 for a routed event and passes the exact event to the provider", async () => {
    const response = await POST(
      request({
        body: {
          type: "build.finished",
          data: { status: "ok", count: 2 },
          role: "user",
        },
      }),
      context(),
    );
    expect(response.status).toBe(202);
    await expect(response.json()).resolves.toEqual({ accepted: true, routed: true, duplicate: false });
    expect(mocks.deliverInboundWebhook).toHaveBeenCalledTimes(1);
    expect(mocks.deliverInboundWebhook).toHaveBeenCalledWith("bridge", {
      type: "build.finished",
      data: { status: "ok", count: 2 },
      role: "user",
    });
  });

  it("uses the Idempotency-Key header as the delivery id", async () => {
    const response = await POST(
      request({
        idempotencyKey: "delivery-1",
        body: { type: "build.finished", data: {} },
      }),
      context(),
    );
    expect(response.status).toBe(202);
    expect(mocks.deliverInboundWebhook).toHaveBeenCalledWith("bridge", {
      type: "build.finished",
      data: {},
      id: "delivery-1",
    });
  });

  it("prefers the body id over the Idempotency-Key header", async () => {
    const response = await POST(
      request({
        idempotencyKey: "header-id",
        body: { type: "build.finished", data: {}, id: "body-id" },
      }),
      context(),
    );
    expect(response.status).toBe(202);
    expect(mocks.deliverInboundWebhook).toHaveBeenCalledWith("bridge", {
      type: "build.finished",
      data: {},
      id: "body-id",
    });
  });

  it("returns 202 with routed false for an unrouted event", async () => {
    mocks.deliverInboundWebhook.mockResolvedValue(accepted({ routed: false }));
    const response = await POST(
      request({ body: { type: "unknown.event", data: {} } }),
      context(),
    );
    expect(response.status).toBe(202);
    await expect(response.json()).resolves.toEqual({ accepted: true, routed: false, duplicate: false });
  });

  it("returns 202 with duplicate true for a replayed delivery", async () => {
    mocks.deliverInboundWebhook.mockResolvedValue(accepted({ routed: false, duplicate: true }));
    const response = await POST(
      request({ body: { type: "build.finished", data: {}, id: "delivery-1" } }),
      context(),
    );
    expect(response.status).toBe(202);
    await expect(response.json()).resolves.toEqual({ accepted: true, routed: false, duplicate: true });
  });

  it.each([
    ["the provider returns null", null],
    ["the provider does not accept the event", { accepted: false, duplicate: false, routed: false }],
  ])("returns 503 when %s", async (_label, result) => {
    mocks.deliverInboundWebhook.mockResolvedValue(result);
    const response = await POST(
      request({ body: { type: "build.finished", data: {} } }),
      context(),
    );
    expect(response.status).toBe(503);
    await expect(response.json()).resolves.toEqual({ error: "bridge is not running" });
  });
});

describe("reply target headers", () => {
  it("accepts the device role and forwards it on the event", async () => {
    const response = await POST(
      request({ body: { type: "chat.message", data: { text: "hi" }, role: "device" } }),
      context(),
    );
    expect(response.status).toBe(202);
    expect(mocks.deliverInboundWebhook).toHaveBeenCalledWith("bridge", {
      type: "chat.message",
      data: { text: "hi" },
      role: "device",
    });
  });

  it("attaches the validated reply target from the headers to the event", async () => {
    const response = await POST(
      request({
        body: { type: "chat.message", data: {}, role: "device" },
        replyUrl: "http://localhost:9001/hook",
        replyToken: "  secret-token  ",
        deviceName: "  Jarela \t Pet  ",
      }),
      context(),
    );
    expect(response.status).toBe(202);
    expect(mocks.deliverInboundWebhook).toHaveBeenCalledWith("bridge", {
      type: "chat.message",
      data: {},
      role: "device",
      reply: {
        url: "http://localhost:9001/hook",
        token: "secret-token",
        deviceName: "Jarela Pet",
      },
    });
  });

  it("omits the reply target when no reply headers are present", async () => {
    const response = await POST(
      request({ body: { type: "build.finished", data: {} } }),
      context(),
    );
    expect(response.status).toBe(202);
    const event = mocks.deliverInboundWebhook.mock.calls[0][1] as Record<string, unknown>;
    expect(event).not.toHaveProperty("reply");
  });

  it("ignores blank reply headers", async () => {
    const response = await POST(
      request({
        body: { type: "build.finished", data: {} },
        replyUrl: "   ",
        replyToken: "  ",
        deviceName: "  \n\t ",
      }),
      context(),
    );
    expect(response.status).toBe(202);
    const event = mocks.deliverInboundWebhook.mock.calls[0][1] as Record<string, unknown>;
    expect(event).not.toHaveProperty("reply");
  });

  it("rejects a non-loopback reply URL with 400", async () => {
    const response = await POST(
      request({
        body: { type: "build.finished", data: {} },
        replyUrl: "https://example.com/hook",
      }),
      context(),
    );
    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({
      error: "X-Jarela-Reply-Url must be an http(s) loopback URL",
    });
    expect(mocks.deliverInboundWebhook).not.toHaveBeenCalled();
  });

  it("rejects a malformed reply URL with 400", async () => {
    const response = await POST(
      request({
        body: { type: "build.finished", data: {} },
        replyUrl: "not a url",
      }),
      context(),
    );
    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({
      error: "X-Jarela-Reply-Url must be an http(s) loopback URL",
    });
    expect(mocks.deliverInboundWebhook).not.toHaveBeenCalled();
  });

  it("rejects a reply token longer than 512 characters with 400", async () => {
    const response = await POST(
      request({
        body: { type: "build.finished", data: {} },
        replyToken: "t".repeat(513),
      }),
      context(),
    );
    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({
      error: "X-Jarela-Reply-Token must be at most 512 characters",
    });
    expect(mocks.deliverInboundWebhook).not.toHaveBeenCalled();
  });

  it("truncates an overlong device name to 80 characters", async () => {
    const response = await POST(
      request({
        body: { type: "build.finished", data: {} },
        replyUrl: "http://127.0.0.1:9001/reply",
        deviceName: "n".repeat(120),
      }),
      context(),
    );
    expect(response.status).toBe(202);
    const event = mocks.deliverInboundWebhook.mock.calls[0][1] as {
      reply: { url: string; token: string | null; deviceName: string | null };
    };
    expect(event.reply.deviceName).toBe("n".repeat(80));
  });
});
