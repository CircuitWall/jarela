import { beforeEach, describe, expect, it, vi } from "vitest";

const locks = vi.hoisted(() => ({ master: false, screen: false }));
vi.mock("@/lib/crypto/master-key", () => ({ isMasterKeyLocked: () => locks.master }));
vi.mock("@/lib/security/screen-lock", () => ({ isScreenLocked: () => locks.screen }));

import { localExecutionGuard, loopbackOnly } from "./local-execution-guard";

const req = (headers: Record<string, string>) => new Request("http://localhost/x", { headers });

beforeEach(() => {
  locks.master = false;
  locks.screen = false;
});

// One definition of "this request came from the machine itself", used by every loopback-only route.
describe("loopbackOnly", () => {
  it("accepts a plain loopback request", () => {
    expect(loopbackOnly(req({ host: "localhost:4312" }))).toBeNull();
    expect(loopbackOnly(req({ host: "127.0.0.1:4312" }))).toBeNull();
  });

  it("refuses a request whose Host is not loopback", async () => {
    const res = loopbackOnly(req({ host: "mac.tail1234.ts.net" }));
    expect(res?.status).toBe(403);
    expect(await res?.json()).toEqual({ error: "loopback-only" });
  });

  // A Host header is client-controlled; a Tailscale identity means the request came through the proxy.
  it("refuses a request that carries a Tailscale identity even when Host says localhost", async () => {
    const res = loopbackOnly(req({ host: "localhost:4312", "tailscale-user-login": "me@example.com" }));
    expect(res?.status).toBe(403);
    expect(await res?.json()).toEqual({ error: "loopback-only" });
  });

  it("refuses a request with no Host at all", () => {
    expect(loopbackOnly(new Request("http://localhost/x"))?.status).toBe(403);
  });

  it("does not care about lock state: that is the caller's concern", () => {
    locks.master = true;
    locks.screen = true;
    expect(loopbackOnly(req({ host: "localhost" }))).toBeNull();
  });
});

describe("localExecutionGuard", () => {
  it("is loopbackOnly plus a lock check", async () => {
    expect(localExecutionGuard(req({ host: "localhost" }))).toBeNull();
    expect(localExecutionGuard(req({ host: "localhost", "tailscale-user-login": "me@example.com" }))?.status).toBe(403);
    locks.screen = true;
    const res = localExecutionGuard(req({ host: "localhost" }));
    expect(res?.status).toBe(423);
    expect(await res?.json()).toEqual({ error: "locked" });
    locks.screen = false;
    locks.master = true;
    expect(localExecutionGuard(req({ host: "localhost" }))?.status).toBe(423);
  });

  it("answers 403 before 423 so a remote caller learns nothing about the lock", () => {
    locks.master = true;
    expect(localExecutionGuard(req({ host: "mac.tail1234.ts.net" }))?.status).toBe(403);
  });
});
