import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BridgeRouteRow } from "@/lib/stores/bridges";
import type { InboundMessage } from "../../types";

const { resolveRouteMock } = vi.hoisted(() => ({
  resolveRouteMock: vi.fn(),
}));

vi.mock("@/lib/bridges/router", () => ({
  resolveRoute: (...args: unknown[]) => resolveRouteMock(...args),
}));

import { WebhookBridgeAdapter } from "./adapter";

function route(agentId: string): BridgeRouteRow {
  return { agent_id: agentId } as BridgeRouteRow;
}

function fakeResponse(overrides: Record<string, unknown> = {}) {
  return { ok: true, status: 204, statusText: "No Content", body: null, ...overrides };
}

beforeEach(() => {
  vi.restoreAllMocks();
  resolveRouteMock.mockReset();
  resolveRouteMock.mockReturnValue(route("route-agent"));
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("WebhookBridgeAdapter", () => {
  it("is idempotent on start and stop and reports status", async () => {
    const adapter = new WebhookBridgeAdapter("bridge-1");
    const status = vi.fn();
    adapter.onStatusChange(status);

    await adapter.start();
    await adapter.start();
    expect(status).toHaveBeenCalledTimes(1);
    expect(status).toHaveBeenCalledWith({ status: "connected" });

    await adapter.stop();
    await adapter.stop();
    expect(status).toHaveBeenCalledTimes(2);
    expect(status).toHaveBeenLastCalledWith({ status: "disconnected" });
  });

  it("maps a routed event onto an inbound message", async () => {
    const adapter = new WebhookBridgeAdapter("bridge-1");
    const inbound = vi.fn();
    adapter.onInboundMessage(inbound);
    await adapter.start();

    const result = await adapter.deliverWebhookEvent({
      type: "example.user_message",
      data: { text: "hello", nested: { n: 1 } },
      role: "counterpart",
      id: "evt-1",
    });

    expect(result).toEqual({ accepted: true, duplicate: false, routed: true });
    expect(resolveRouteMock).toHaveBeenCalledWith("bridge-1", "example.user_message");
    expect(inbound).toHaveBeenCalledTimes(1);

    const message = inbound.mock.calls[0][0] as InboundMessage;
    expect(message).toMatchObject({
      remote_jid: "example.user_message",
      push_name: "Webhook",
      chat_name: "example.user_message",
      sender_jid: "webhook",
      sender_name: "Webhook",
      message_id: "evt-1",
      is_group: false,
      participant_jid: null,
      role: "counterpart",
    });
    expect(message.text).toContain('Webhook event "example.user_message"');
    expect(message.text).toContain('"text": "hello"');
    expect(message.text).toContain('"n": 1');
    expect(message.timestamp).toBe(new Date(message.timestamp as string).toISOString());
  });

  it("defaults the role to system when the sender omits it", async () => {
    const adapter = new WebhookBridgeAdapter("bridge-1");
    const inbound = vi.fn();
    adapter.onInboundMessage(inbound);
    await adapter.start();

    await adapter.deliverWebhookEvent({
      type: "example.activity",
      data: { kind: "ping" },
    });

    expect(inbound).toHaveBeenCalledWith(expect.objectContaining({ role: "system", message_id: null }));
  });

  it("accepts but does not dispatch an event type with no route", async () => {
    resolveRouteMock.mockReturnValue(null);
    const adapter = new WebhookBridgeAdapter("bridge-1");
    const inbound = vi.fn();
    adapter.onInboundMessage(inbound);
    await adapter.start();

    const result = await adapter.deliverWebhookEvent({
      type: "example.activity",
      data: { kind: "ping" },
    });

    expect(result).toEqual({ accepted: true, duplicate: false, routed: false });
    expect(resolveRouteMock).toHaveBeenCalledWith("bridge-1", "example.activity");
    expect(inbound).not.toHaveBeenCalled();
  });

  it("deduplicates repeated delivery ids without dispatching again", async () => {
    const adapter = new WebhookBridgeAdapter("bridge-1");
    const inbound = vi.fn();
    adapter.onInboundMessage(inbound);
    await adapter.start();

    const event = { type: "example.user_message", data: { n: 1 }, id: "evt-dup" };
    expect(await adapter.deliverWebhookEvent(event)).toEqual({
      accepted: true,
      duplicate: false,
      routed: true,
    });
    expect(await adapter.deliverWebhookEvent(event)).toEqual({
      accepted: true,
      duplicate: true,
      routed: false,
    });

    expect(inbound).toHaveBeenCalledTimes(1);
    // Dedupe runs before route resolution, so the replay never re-resolves.
    expect(resolveRouteMock).toHaveBeenCalledTimes(1);
  });

  it("rejects delivery when stopped or without an inbound handler", async () => {
    const notStarted = new WebhookBridgeAdapter("bridge-1");
    const notStartedHandler = vi.fn();
    notStarted.onInboundMessage(notStartedHandler);
    expect(await notStarted.deliverWebhookEvent({ type: "example.user_message", data: {} })).toEqual({
      accepted: false,
      duplicate: false,
      routed: false,
    });

    const noHandler = new WebhookBridgeAdapter("bridge-1");
    await noHandler.start();
    expect(await noHandler.deliverWebhookEvent({ type: "example.user_message", data: {} })).toEqual({
      accepted: false,
      duplicate: false,
      routed: false,
    });

    const stopped = new WebhookBridgeAdapter("bridge-1");
    const stoppedHandler = vi.fn();
    stopped.onInboundMessage(stoppedHandler);
    await stopped.start();
    await stopped.stop();
    expect(await stopped.deliverWebhookEvent({ type: "example.user_message", data: {} })).toEqual({
      accepted: false,
      duplicate: false,
      routed: false,
    });

    expect(notStartedHandler).not.toHaveBeenCalled();
    expect(stoppedHandler).not.toHaveBeenCalled();
    expect(resolveRouteMock).not.toHaveBeenCalled();
  });

  it("tracks observed event types for the chat directory, newest first", async () => {
    resolveRouteMock.mockReturnValue(null);
    const adapter = new WebhookBridgeAdapter("bridge-1");
    adapter.onInboundMessage(vi.fn());
    await adapter.start();

    const now = vi.spyOn(Date, "now");
    now.mockReturnValueOnce(1_000);
    await adapter.deliverWebhookEvent({ type: "example.old", data: {} });
    now.mockReturnValueOnce(2_000);
    await adapter.deliverWebhookEvent({ type: "example.new", data: {} });

    expect(adapter.listChats()).toEqual([
      { remote_jid: "example.new", name: "example.new", is_group: false, last_message_at: 2_000 },
      { remote_jid: "example.old", name: "example.old", is_group: false, last_message_at: 1_000 },
    ]);
  });

  it("bounds large payloads with a truncation marker", async () => {
    const adapter = new WebhookBridgeAdapter("bridge-1");
    const inbound = vi.fn();
    adapter.onInboundMessage(inbound);
    await adapter.start();

    await adapter.deliverWebhookEvent({
      type: "example.big",
      data: { blob: "x".repeat(9_000) },
    });

    const message = inbound.mock.calls[0][0] as InboundMessage;
    expect(message.text).toContain('Webhook event "example.big"');
    expect(message.text).toContain("[truncated]");
    expect(message.text.length).toBeLessThan(9_000);
  });

  it("maps the delivery device name onto the sender label", async () => {
    const adapter = new WebhookBridgeAdapter("bridge-1");
    const inbound = vi.fn();
    adapter.onInboundMessage(inbound);
    await adapter.start();

    await adapter.deliverWebhookEvent({
      type: "example.chat",
      data: { text: "hi" },
      role: "device",
      reply: { url: "http://127.0.0.1:9000/reply", deviceName: "Jarela Pet" },
    });

    expect(inbound).toHaveBeenCalledWith(expect.objectContaining({
      remote_jid: "example.chat",
      push_name: "Jarela Pet",
      sender_name: "Jarela Pet",
      sender_jid: "webhook",
      chat_name: "example.chat",
      role: "device",
    }));
  });

  it("posts the agent reply to the callback target with headers and body", async () => {
    const fetchMock = vi.fn().mockResolvedValue(fakeResponse());
    vi.stubGlobal("fetch", fetchMock);
    const adapter = new WebhookBridgeAdapter("bridge-1");
    adapter.onInboundMessage(vi.fn());
    await adapter.start();
    await adapter.deliverWebhookEvent({
      type: "example.chat",
      data: {},
      reply: { url: "http://127.0.0.1:9000/reply", token: "s3cret" },
    });

    await adapter.sendText("example.chat", "hello back");

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("http://127.0.0.1:9000/reply");
    expect(init.method).toBe("POST");
    expect(init.redirect).toBe("manual");
    expect(init.headers).toEqual({
      "content-type": "application/json",
      authorization: "Bearer s3cret",
    });
    expect(JSON.parse(String(init.body))).toEqual({
      type: "reply",
      bridge_id: "bridge-1",
      remote_jid: "example.chat",
      text: "hello back",
    });
    expect(init.signal).toBeInstanceOf(AbortSignal);
  });

  it("omits the bearer header when the target has no token", async () => {
    const fetchMock = vi.fn().mockResolvedValue(fakeResponse());
    vi.stubGlobal("fetch", fetchMock);
    const adapter = new WebhookBridgeAdapter("bridge-1");
    adapter.onInboundMessage(vi.fn());
    await adapter.start();
    await adapter.deliverWebhookEvent({
      type: "example.chat",
      data: {},
      reply: { url: "http://127.0.0.1:9000/reply" },
    });

    await adapter.sendText("example.chat", "hi");

    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(init.headers).toEqual({ "content-type": "application/json" });
  });

  it("sends nothing and logs when no reply target is stored", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const adapter = new WebhookBridgeAdapter("bridge-1");
    await adapter.start();

    await expect(adapter.sendText("example.chat", "hi")).resolves.toBeUndefined();

    expect(fetchMock).not.toHaveBeenCalled();
    expect(log).toHaveBeenCalledWith("[bridge bridge-1] no reply target for example.chat");
  });

  it("throws on a non-2xx reply response, including redirects", async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(fakeResponse({ ok: false, status: 502, statusText: "Bad Gateway" }))
      .mockResolvedValueOnce(fakeResponse({ ok: false, status: 302, statusText: "Found" }));
    vi.stubGlobal("fetch", fetchMock);
    const adapter = new WebhookBridgeAdapter("bridge-1");
    adapter.onInboundMessage(vi.fn());
    await adapter.start();
    await adapter.deliverWebhookEvent({
      type: "example.chat",
      data: {},
      reply: { url: "http://127.0.0.1:9000/reply" },
    });

    await expect(adapter.sendText("example.chat", "hi")).rejects.toThrow("HTTP 502");
    await expect(adapter.sendText("example.chat", "hi")).rejects.toThrow("HTTP 302");
  });

  it("throws a concise error when the callback cannot be reached", async () => {
    const fetchMock = vi.fn().mockRejectedValue(new TypeError("fetch failed"));
    vi.stubGlobal("fetch", fetchMock);
    const adapter = new WebhookBridgeAdapter("bridge-1");
    adapter.onInboundMessage(vi.fn());
    await adapter.start();
    await adapter.deliverWebhookEvent({
      type: "example.chat",
      data: {},
      reply: { url: "http://127.0.0.1:9000/reply" },
    });

    await expect(adapter.sendText("example.chat", "hi")).rejects.toThrow(
      "webhook reply failed for example.chat: fetch failed",
    );
  });

  it("posts a best-effort typing event and swallows every failure", async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(fakeResponse())
      .mockRejectedValueOnce(new Error("typing transport down"))
      .mockResolvedValueOnce(fakeResponse({ ok: false, status: 500 }));
    vi.stubGlobal("fetch", fetchMock);
    const adapter = new WebhookBridgeAdapter("bridge-1");
    adapter.onInboundMessage(vi.fn());
    await adapter.start();
    await adapter.deliverWebhookEvent({
      type: "example.chat",
      data: {},
      reply: { url: "http://127.0.0.1:9000/reply", token: "tok" },
    });

    await adapter.sendTyping("example.chat", true);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("http://127.0.0.1:9000/reply");
    expect(init.headers).toMatchObject({ authorization: "Bearer tok" });
    expect(JSON.parse(String(init.body))).toEqual({
      type: "typing",
      bridge_id: "bridge-1",
      remote_jid: "example.chat",
      typing: true,
    });

    await expect(adapter.sendTyping("example.chat", false)).resolves.toBeUndefined();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    await expect(adapter.sendTyping("example.chat", true)).resolves.toBeUndefined();
    expect(fetchMock).toHaveBeenCalledTimes(3);

    // No target: typing is a silent no-op.
    await expect(adapter.sendTyping("unknown.chat", true)).resolves.toBeUndefined();
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("forgets reply targets on stop", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const adapter = new WebhookBridgeAdapter("bridge-1");
    adapter.onInboundMessage(vi.fn());
    await adapter.start();
    await adapter.deliverWebhookEvent({
      type: "example.chat",
      data: {},
      reply: { url: "http://127.0.0.1:9000/reply" },
    });

    await adapter.stop();
    await adapter.sendText("example.chat", "hi");

    expect(fetchMock).not.toHaveBeenCalled();
    expect(log).toHaveBeenCalledWith("[bridge bridge-1] no reply target for example.chat");
  });

  it("clears a chat's target when a later routed delivery carries none", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    vi.spyOn(console, "log").mockImplementation(() => {});
    const adapter = new WebhookBridgeAdapter("bridge-1");
    adapter.onInboundMessage(vi.fn());
    await adapter.start();
    await adapter.deliverWebhookEvent({
      type: "example.chat",
      data: {},
      reply: { url: "http://127.0.0.1:9000/reply" },
    });

    await adapter.deliverWebhookEvent({ type: "example.chat", data: { telemetry: true } });
    await adapter.sendText("example.chat", "hi");

    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("stores nothing for unrouted or duplicate deliveries", async () => {
    const fetchMock = vi.fn().mockResolvedValue(fakeResponse());
    vi.stubGlobal("fetch", fetchMock);
    vi.spyOn(console, "log").mockImplementation(() => {});
    const adapter = new WebhookBridgeAdapter("bridge-1");
    adapter.onInboundMessage(vi.fn());
    await adapter.start();

    resolveRouteMock.mockReturnValueOnce(null);
    await adapter.deliverWebhookEvent({
      type: "example.unrouted",
      data: {},
      reply: { url: "http://127.0.0.1:9000/unrouted" },
    });
    await adapter.sendText("example.unrouted", "hi");
    expect(fetchMock).not.toHaveBeenCalled();

    await adapter.deliverWebhookEvent({
      type: "example.chat",
      data: {},
      id: "evt-1",
      reply: { url: "http://127.0.0.1:9000/first" },
    });
    await adapter.deliverWebhookEvent({
      type: "example.chat",
      data: {},
      id: "evt-1",
      reply: { url: "http://127.0.0.1:9000/replayed" },
    });
    await adapter.sendText("example.chat", "hi");
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0][0]).toBe("http://127.0.0.1:9000/first");
  });

  it("bounds the reply-target map and evicts the oldest target", async () => {
    const fetchMock = vi.fn().mockResolvedValue(fakeResponse());
    vi.stubGlobal("fetch", fetchMock);
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const adapter = new WebhookBridgeAdapter("bridge-1");
    adapter.onInboundMessage(vi.fn());
    await adapter.start();

    for (let i = 0; i <= 100; i++) {
      await adapter.deliverWebhookEvent({
        type: `example.type_${i}`,
        data: {},
        reply: { url: `http://127.0.0.1:9000/${i}` },
      });
    }

    await adapter.sendText("example.type_0", "oldest");
    expect(fetchMock).not.toHaveBeenCalled();
    expect(log).toHaveBeenCalledWith("[bridge bridge-1] no reply target for example.type_0");

    await adapter.sendText("example.type_100", "newest");
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0][0]).toBe("http://127.0.0.1:9000/100");
  });
});
