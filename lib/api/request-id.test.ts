import { describe, expect, it, vi } from "vitest";
import { NextRequest, NextResponse } from "next/server";
import { REQUEST_ID_HEADER } from "@/api/error-presentation";

const auth = vi.hoisted(() => ({
  allowed: true,
  reason: "loopback" as "loopback" | "no-identity",
  identity: null as string | null,
}));

vi.mock("@/lib/auth/access", () => ({
  requireAccess: () => ({
    allowed: auth.allowed,
    reason: auth.allowed ? auth.reason : auth.reason,
    identity: auth.identity,
  }),
  validateRequestOrigin: () => ({ allowed: true, reason: "same-origin" }),
}));
vi.mock("@/lib/crypto/master-key", () => ({ isMasterKeyLocked: () => false }));
vi.mock("@/lib/security/screen-lock", () => ({ isScreenLocked: () => false, recordUserActivity: vi.fn() }));

import { attachRequestId, requestIdFromHeaders, resolveRequestId, withRequestIdHeader } from "./request-id";
import { proxy } from "@/proxy";

describe("request ID helpers", () => {
  it("preserves a valid incoming ID and generates one when absent or malformed", () => {
    const valid = new Headers({ [REQUEST_ID_HEADER]: "req-12345678" });
    expect(resolveRequestId(valid)).toBe("req-12345678");
    expect(requestIdFromHeaders(valid)).toBe("req-12345678");

    const generated = resolveRequestId(new Headers());
    expect(generated).toMatch(/^[A-Za-z0-9._:-]{1,128}$/);
    expect(resolveRequestId(new Headers({ [REQUEST_ID_HEADER]: "bad header" }))).not.toBe("bad header");
  });

  it("attaches headers without mutating the caller's Headers", () => {
    const original = new Headers({ "x-other": "value" });
    const next = withRequestIdHeader(original, "req-header123");
    expect(next.get(REQUEST_ID_HEADER)).toBe("req-header123");
    expect(next.get("x-other")).toBe("value");
    expect(original.has(REQUEST_ID_HEADER)).toBe(false);

    const response = new Response("ok");
    expect(attachRequestId(response, "req-resp123").headers.get(REQUEST_ID_HEADER)).toBe("req-resp123");
  });
});

describe("proxy request ID propagation", () => {
  it("adds a request ID to allowed responses and forwards it to routes", () => {
    auth.allowed = true;
    auth.reason = "loopback";
    const request = new NextRequest("http://localhost:4312/api/v1/agents", { method: "GET" });
    const response = proxy(request);
    const requestId = response.headers.get(REQUEST_ID_HEADER);
    expect(requestId).toBeTruthy();
    expect(response.headers.get("x-middleware-request-x-request-id")).toBe(requestId);
  });

  it("uses an incoming request ID on direct rejection responses", () => {
    auth.allowed = false;
    auth.reason = "no-identity";
    const request = new NextRequest("http://example.test/api/v1/agents", {
      method: "GET",
      headers: { [REQUEST_ID_HEADER]: "req-incoming1" },
    });
    const response = proxy(request);
    expect(response.status).toBe(403);
    expect(response.headers.get(REQUEST_ID_HEADER)).toBe("req-incoming1");
    auth.allowed = true;
    auth.reason = "loopback";
  });

  it("creates a request ID when an incoming value is unsafe", () => {
    auth.allowed = true;
    const request = new NextRequest("http://localhost:4312/api/v1/agents", {
      method: "GET",
      headers: { [REQUEST_ID_HEADER]: "bad value with spaces" },
    });
    const response = proxy(request);
    expect(response.headers.get(REQUEST_ID_HEADER)).not.toBe("bad value with spaces");
    expect(response.headers.get(REQUEST_ID_HEADER)).toMatch(/^[A-Za-z0-9._:-]{1,128}$/);
    expect(response).toBeInstanceOf(NextResponse);
  });
});
