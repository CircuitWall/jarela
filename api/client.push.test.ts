// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from "vitest";
import { api } from "./client";

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    headers: { "Content-Type": "application/json" },
  });
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("api.push", () => {
  it("reads the config, subscribes, and unsubscribes through the v1 routes", async () => {
    const fetchMock = vi.fn()
      .mockImplementation(() => Promise.resolve(jsonResponse({})));
    vi.stubGlobal("fetch", fetchMock);

    await api.push.config();
    await api.push.subscribe({
      endpoint: "https://push.example/sub",
      keys: { p256dh: "p", auth: "a" },
      user_agent: "Test/1",
    });
    await api.push.unsubscribe("abc123");

    const calls = fetchMock.mock.calls.filter(([url]) => String(url).startsWith("/api/v1/push"));
    expect(calls).toHaveLength(3);
    expect(calls[0][0]).toBe("/api/v1/push");
    expect(calls[1][0]).toBe("/api/v1/push/subscriptions");
    expect(calls[1][1]).toMatchObject({ method: "POST" });
    expect(JSON.parse(String(calls[1][1].body))).toEqual({
      endpoint: "https://push.example/sub",
      keys: { p256dh: "p", auth: "a" },
      user_agent: "Test/1",
    });
    expect(calls[2][0]).toBe("/api/v1/push/subscriptions/abc123");
    expect(calls[2][1]).toMatchObject({ method: "DELETE" });
  });
});
