/**
 * Regenerates the wire fixtures used by the Swift tests in
 * mobile/JarelaKit/Tests/JarelaKitTests/Fixtures.
 *
 * Every fixture is the byte output of a REAL route handler (or of proxy.ts)
 * running against a temporary database, not a hand-written payload. The Swift
 * client is tested against what the server actually sends. The shell itself
 * only calls liveness, agents, pending-actions and the three screen-unlock
 * routes (security state, device enrol, device unlock; ADR-0155). The web UI
 * makes every other call from inside its web view, so those are the only
 * routes captured here. Re-run this after any change to them (ADR-0154):
 *
 *   npx vitest run --config mobile/scripts/vitest.capture.config.mts
 *
 * This file is outside the main vitest `include` globs, so CI never runs it.
 */
import { describe, expect, it, vi } from "vitest";
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { NextRequest } from "next/server";

const lock = vi.hoisted(() => ({ master: false, screen: false }));
vi.mock("@/lib/scheduler", () => ({ startScheduler: () => {} }));
vi.mock("@/lib/bridges/runtime", async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  startAllBridges: async () => {},
}));
vi.mock("@/lib/crypto/master-key", async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  isMasterKeyLocked: () => lock.master,
}));
vi.mock("@/lib/security/screen-lock", async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  isScreenLocked: () => lock.screen,
}));

// Give the temporary data directory its own key file so the run never reads or creates the
// developer's real OS keychain entry (initMasterKey prefers `.secret-key` over the keychain).
writeFileSync(path.join(process.env.JARELA_DB_DIR!, ".secret-key"), randomBytes(32), { mode: 0o600 });

const FIXTURES = path.resolve(import.meta.dirname, "../JarelaKit/Tests/JarelaKitTests/Fixtures");
mkdirSync(FIXTURES, { recursive: true });

// A second, throwaway data directory holding a PIN-wrapped key file, built the way
// app/api/v1/security/devices/route.test.ts builds it. It never touches the OS keychain: the master key
// module reads `.secret-key.enc` from this directory, and the PIN below exists only inside this script.
const { wrapMasterKey } = await import("@/lib/crypto/pin-wrap");
const PIN = "135790";
const pinRoot = mkdtempSync(path.join(tmpdir(), "jarela-capture-pin-"));
writeFileSync(path.join(pinRoot, ".secret-key.enc"), wrapMasterKey(Buffer.alloc(32, 0x77), PIN), { mode: 0o600 });
const DEVICE_SECRET = "A".repeat(43);

const { proxy } = await import("@/proxy");
const { upsertAgentConfig } = await import("@/lib/stores/agent-configs");
const { addToWhitelist } = await import("@/lib/stores/access");
const { createPendingAction } = await import("@/lib/stores/pending-actions");
const agentsRoute = await import("@/app/api/v1/agents/route");
const pendingRoute = await import("@/app/api/v1/pending-actions/route");
const livenessRoute = await import("@/app/api/v1/health/liveness/route");
const stateRoute = await import("@/app/api/v1/security/state/route");
const devicesRoute = await import("@/app/api/v1/security/devices/route");
const deviceUnlockRoute = await import("@/app/api/v1/security/device-unlock/route");
const { __resetMasterKeyForTests, initMasterKey, unlockMasterKey } = await import("@/lib/crypto/master-key");
const { __resetPinRateLimitForTests } = await import("@/lib/auth/pin-rate-limit");
const { resetConfigCache } = await import("@/lib/env/config");
const { deleteSetting } = await import("@/lib/stores/app-settings-json");

const req = (url: string, init?: ConstructorParameters<typeof NextRequest>[1]) =>
  new NextRequest(`http://localhost${url}`, init);

async function saveRest(name: string, res: Response) {
  const text = await res.text();
  const contentType = res.headers.get("content-type") ?? "";
  const body = contentType.includes("json") && text ? JSON.parse(text) : text;
  // Retry-After is the one header the client reads, so it is saved only on the responses that carry it.
  const retryAfter = res.headers.get("retry-after");
  writeFileSync(
    path.join(FIXTURES, `${name}.json`),
    JSON.stringify(
      { status: res.status, content_type: contentType, ...(retryAfter ? { headers: { "retry-after": retryAfter } } : {}), body },
      null,
      2,
    ) + "\n",
  );
}

describe("capture iOS shell fixtures from the real handlers", () => {
  upsertAgentConfig({ id: "assistant", name: "Assistant", icon: "🤖", identity: "You help.", instructions: "Be brief.", tools: [], is_default: true });
  upsertAgentConfig({ id: "researcher", name: "Researcher", icon: null, identity: "You research.", instructions: "Cite.", tools: ["web_search"] });

  it("REST bodies", async () => {
    await saveRest("agents-list", agentsRoute.GET());
    await saveRest("liveness", await livenessRoute.GET());
    createPendingAction({ agent_id: "assistant", kind: "update_agent", payload: { agent_id: "assistant", changes: { name: "Helper" } }, reason: "Rename the agent." });
    createPendingAction({ agent_id: "assistant", kind: "execute_skill", payload: { request_id: "r1", skill: "deploy" }, reason: "Run the deploy skill." });
    createPendingAction({ agent_id: "researcher", kind: "ask_choice", payload: { question: "Which source?", options: [{ id: "a", label: "A" }, { id: "b", label: "B" }] } });
    await saveRest("pending-actions", await pendingRoute.GET(req("/api/v1/pending-actions?status=pending")));
  });

  it("proxy refusals", async () => {
    addToWhitelist("me@example.com");
    const remote = (headers: Record<string, string>, path = "/api/v1/agents") =>
      proxy(new NextRequest(`https://mac.tail1234.ts.net${path}`, { headers: { host: "mac.tail1234.ts.net", ...headers } }));
    await saveRest("proxy-no-identity", await remote({}));
    await saveRest("proxy-not-whitelisted", await remote({ "tailscale-user-login": "stranger@example.com" }));
    expect((await remote({ "tailscale-user-login": "me@example.com" })).status).toBe(200);
    lock.master = true;
    await saveRest("proxy-master-key-locked", await remote({ "tailscale-user-login": "me@example.com" }));
    // Liveness and the lock state stay reachable while locked, so the shell can tell "up" from "locked".
    expect((await remote({ "tailscale-user-login": "me@example.com" }, "/api/v1/security/state")).status).toBe(200);
    expect((await remote({ "tailscale-user-login": "me@example.com" }, "/api/v1/health/liveness")).status).toBe(200);
    lock.master = false;
    lock.screen = true;
    await saveRest("proxy-screen-locked", await remote({ "tailscale-user-login": "me@example.com" }, "/api/v1/pending-actions"));
    lock.screen = false;
  });

  // Screen unlock (ADR-0155). Master-key state is driven through the real module with the throwaway
  // PIN-wrapped key file; only isMasterKeyLocked (module mock above) and isScreenLocked follow `lock`.
  describe("screen unlock routes", () => {
    const post = (url: string, body: unknown, headers: Record<string, string> = {}) =>
      new Request(`http://localhost:4312${url}`, {
        method: "POST",
        headers: { host: "localhost:4312", "content-type": "application/json", ...headers },
        body: JSON.stringify(body),
      });
    const enrol = (overrides: Record<string, unknown> = {}) =>
      devicesRoute.POST(post("/api/v1/security/devices", { pin: PIN, label: "Test iPhone", secret: DEVICE_SECRET, ...overrides }));
    const unlock = (body: Record<string, unknown>) => deviceUnlockRoute.POST(post("/api/v1/security/device-unlock", body));
    const state = () => stateRoute.GET(new Request("http://localhost:4312/api/v1/security/state"));

    const useKeyFile = (dir: string, unlocked: boolean) => {
      __resetMasterKeyForTests();
      initMasterKey(dir);
      if (unlocked) unlockMasterKey(PIN);
    };
    const reset = () => {
      lock.master = false;
      lock.screen = false;
      __resetPinRateLimitForTests();
      deleteSetting("security.devices");
      delete process.env.JARELA_SCREEN_UNLOCK_MAX_DEVICES;
      resetConfigCache();
    };

    it("security state", async () => {
      reset();
      useKeyFile(pinRoot, true);
      await saveRest("security-state-unlocked", await state());
      lock.screen = true;
      await saveRest("security-state-screen-locked", await state());
      lock.screen = false;
      useKeyFile(pinRoot, false); // real master-key state: "locked"
      await saveRest("security-state-master-key-locked", await state());
      reset();
    });

    it("device enrol", async () => {
      reset();
      useKeyFile(pinRoot, true);
      const created = await enrol();
      expect(created.status).toBe(201);
      await saveRest("device-enrol-created", created);

      await saveRest("device-enrol-bad-pin", await enrol({ pin: "12" })); // not six digits: 400, spends no attempt
      await saveRest("device-enrol-invalid-pin", await enrol({ pin: "000000" }));

      // The first device is already enrolled; with a limit of one the next enrolment is refused.
      process.env.JARELA_SCREEN_UNLOCK_MAX_DEVICES = "1";
      resetConfigCache();
      __resetPinRateLimitForTests();
      await saveRest("device-enrol-device-limit", await enrol({ secret: "B".repeat(43) }));
      reset();

      lock.master = true;
      await saveRest("device-enrol-master-key-locked", await enrol());
      lock.master = false;

      __resetMasterKeyForTests();
      initMasterKey(process.env.JARELA_DB_DIR!); // plain key file: no PIN is set
      await saveRest("device-enrol-no-pin", await enrol());
      reset();
    });

    it("device unlock", async () => {
      reset();
      useKeyFile(pinRoot, true);
      const { device_id } = (await (await enrol()).json()) as { device_id: string };

      lock.screen = true;
      const ok = await unlock({ device_id, secret: DEVICE_SECRET });
      expect(ok.status).toBe(200);
      await saveRest("device-unlock-ok", ok);
      await saveRest("device-unlock-invalid-device", await unlock({ device_id, secret: "B".repeat(43) }));

      lock.master = true;
      await saveRest("device-unlock-master-key-locked", await unlock({ device_id, secret: DEVICE_SECRET }));
      lock.master = false;

      // Repeated failures trip the limiter. The clock is frozen so the captured retry_after_ms is stable.
      __resetPinRateLimitForTests(); // the wrong secret captured above already counted once
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
      for (let i = 0; i < 3; i++) expect((await unlock({ device_id, secret: "C".repeat(43) })).status).toBe(401);
      expect((await unlock({ device_id, secret: "C".repeat(43) })).status).toBe(401);
      const limited = await unlock({ device_id, secret: "C".repeat(43) });
      expect(limited.status).toBe(429);
      await saveRest("device-unlock-rate-limited", limited);
      vi.useRealTimers();
      reset();

      __resetMasterKeyForTests();
      initMasterKey(process.env.JARELA_DB_DIR!); // plain key file: no PIN is set
      await saveRest("device-unlock-no-pin", await unlock({ device_id, secret: DEVICE_SECRET }));
      reset();
    });
  });
});
