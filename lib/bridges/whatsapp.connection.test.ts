import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Connection lifecycle coverage: which WhatsApp version we hand to Baileys,
// and the close-handler policy that decides whether to reconnect. Drives the
// real adapter against a fake Baileys module so the options passed to
// makeWASocket and the persisted status updates are observable.

const harness = vi.hoisted(() => ({
  handlers: new Map<string, (...args: unknown[]) => unknown>(),
  makeOptions: [] as Array<Record<string, unknown>>,
  liveVersion: [2, 3000, 777] as [number, number, number],
  bundledVersion: [2, 3000, 111] as [number, number, number],
  liveFetchFails: false,
}));

vi.mock("@whiskeysockets/baileys", () => ({
  default: (opts: Record<string, unknown>) => {
    harness.makeOptions.push(opts);
    return {
      ev: { on: (event: string, fn: (...args: unknown[]) => unknown) => harness.handlers.set(event, fn) },
      sendMessage: async () => ({ key: { id: "sent-1" } }),
    };
  },
  useMultiFileAuthState: async () => ({ state: {}, saveCreds: async () => {} }),
  fetchLatestBaileysVersion: async () => ({ version: harness.bundledVersion }),
  fetchLatestWaWebVersion: async () => {
    if (harness.liveFetchFails) throw new Error("sw.js unavailable");
    return { version: harness.liveVersion };
  },
  DisconnectReason: { loggedOut: 401 },
  downloadMediaMessage: async () => Buffer.alloc(0),
  Browsers: { ubuntu: () => ["Ubuntu", "Chrome", "1"] },
}));
vi.mock("qrcode", () => ({ toDataURL: async () => "data:," }));
vi.mock("./modules/whatsapp/auth-state", () => ({
  ensureWhatsAppAuthDir: () => "auth-dir",
  removeWhatsAppAuth: () => {},
}));
vi.mock("@/lib/stores/bridges", () => ({
  bumpRouteLastSeenTs: () => {},
  findRoute: () => null,
  getBridge: () => null,
  getRouteLastSeenTsMap: () => new Map(),
}));
vi.mock("./attachment-store", () => ({
  storeCanonicalBridgeAttachment: async () => ({ type: "file_ref" }),
}));

interface StatusUpdateLike {
  status: string;
  error?: string | null;
}

async function startAdapter() {
  const { WhatsAppBridgeAdapter } = await import("./whatsapp");
  const adapter = new WhatsAppBridgeAdapter("wa-test");
  const statuses: StatusUpdateLike[] = [];
  adapter.onStatusChange((u) => statuses.push(u as StatusUpdateLike));
  await adapter.start();
  return { adapter, statuses };
}

async function fireClose(code: number, message = "Connection Failure") {
  const handler = harness.handlers.get("connection.update");
  if (!handler) throw new Error("connection.update handler was not registered");
  await handler({
    connection: "close",
    lastDisconnect: { error: { message, output: { statusCode: code } } },
  });
}

function lastStatus(statuses: StatusUpdateLike[]): StatusUpdateLike | undefined {
  return statuses[statuses.length - 1];
}

beforeEach(() => {
  harness.handlers.clear();
  harness.makeOptions.length = 0;
  harness.liveFetchFails = false;
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("WhatsApp connection lifecycle", () => {
  it("prefers WhatsApp's live client revision over the bundled Baileys version", async () => {
    await startAdapter();
    expect(harness.makeOptions).toHaveLength(1);
    expect(harness.makeOptions[0].version).toEqual(harness.liveVersion);
  });

  it("falls back to the Baileys version when the live revision fetch fails", async () => {
    harness.liveFetchFails = true;
    await startAdapter();
    expect(harness.makeOptions[0].version).toEqual(harness.bundledVersion);
  });

  it("does not reconnect when WhatsApp rejects the client with 405", async () => {
    vi.useFakeTimers();
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    const { statuses } = await startAdapter();
    await fireClose(405);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(harness.makeOptions).toHaveLength(1);
    expect(lastStatus(statuses)?.status).toBe("error");
    expect(lastStatus(statuses)?.error).toContain("405");
    expect(consoleError).toHaveBeenCalled();
  });

  it("keeps retrying transient disconnects", async () => {
    vi.useFakeTimers();
    await startAdapter();
    await fireClose(500, "Connection Closed");
    await vi.advanceTimersByTimeAsync(6_000);
    expect(harness.makeOptions).toHaveLength(2);
  });

  it("does not reconnect after a remote logout", async () => {
    vi.useFakeTimers();
    const { statuses } = await startAdapter();
    await fireClose(401, "Logged Out");
    await vi.advanceTimersByTimeAsync(30_000);
    expect(harness.makeOptions).toHaveLength(1);
    expect(lastStatus(statuses)?.error).toContain("Re-pair");
  });
});
