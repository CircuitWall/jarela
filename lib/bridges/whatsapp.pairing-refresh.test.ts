import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Pairing regression coverage: WhatsApp retires an unpaired companion's
// registration secret with a `companion_reg_refresh` notification after a QR
// scan. Baileys 7.0.0-7.1.1 neither acks it (sendMessageAck reads
// creds.me.id, which is unset before pairing) nor rotates the adv secret the
// QR advertises, so the phone reports "Couldn't link device". The adapter
// must rotate the secret, ack, and re-render the same QR ref - and every later
// QR Baileys emits must carry the rotated secret too.

const harness = vi.hoisted(() => ({
  handlers: new Map<string, (...args: unknown[]) => unknown>(),
  makeOptions: [] as Array<Record<string, unknown>>,
  credsState: {
    creds: { advSecretKey: "OLD-ADV-SECRET", me: null as { id?: string } | null },
    keys: {},
  },
  saveCreds: vi.fn(async () => {}),
  sendNode: vi.fn(async (_node: unknown) => {}),
  ws: null as EventEmitter | null,
  nativeRefreshHandler: false,
}));

vi.mock("@whiskeysockets/baileys", () => ({
  default: (opts: Record<string, unknown>) => {
    harness.makeOptions.push(opts);
    const ws = new EventEmitter();
    if (harness.nativeRefreshHandler) {
      // Stand-in for a Baileys release that handles the notification itself.
      ws.on("CB:notification,type:companion_reg_refresh", () => {});
    }
    harness.ws = ws;
    return {
      ev: { on: (event: string, fn: (...args: unknown[]) => unknown) => harness.handlers.set(event, fn) },
      ws,
      authState: harness.credsState,
      sendNode: harness.sendNode,
      sendMessage: async () => ({ key: { id: "sent-1" } }),
    };
  },
  useMultiFileAuthState: async () => ({ state: harness.credsState, saveCreds: harness.saveCreds }),
  fetchLatestBaileysVersion: async () => ({ version: [2, 3000, 111] }),
  fetchLatestWaWebVersion: async () => ({ version: [2, 3000, 777] }),
  DisconnectReason: { loggedOut: 401 },
  downloadMediaMessage: async () => Buffer.alloc(0),
  Browsers: { ubuntu: () => ["Ubuntu", "Chrome", "1"] },
}));
vi.mock("qrcode", () => ({ toDataURL: async (value: string) => `data:${value}` }));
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

const REFRESH_EVENT = "CB:notification,type:companion_reg_refresh";
const QR_HEAD = "https://wa.me/settings/linked_devices";

interface StatusUpdateLike {
  status: string;
  qr_data_url?: string | null;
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

async function fireQr(ref: string, adv: string) {
  const handler = harness.handlers.get("connection.update");
  if (!handler) throw new Error("connection.update handler was not registered");
  await handler({ qr: `${QR_HEAD}#${ref},NOISE,IDENT,${adv},10` });
}

function refreshNotification(childTag?: string) {
  return {
    tag: "notification",
    attrs: { id: "n-1", from: "s.whatsapp.net", type: "companion_reg_refresh" },
    content: childTag ? [{ tag: childTag, attrs: {} }] : [],
  };
}

async function fireRefresh(childTag: string | undefined = "companion_reg_refresh") {
  const handler = harness.ws?.listeners(REFRESH_EVENT)[0] as ((node: unknown) => void) | undefined;
  if (!handler) throw new Error("companion_reg_refresh listener was not registered");
  handler(refreshNotification(childTag));
  // The adapter handles the notification asynchronously.
  await vi.waitFor(() => {
    expect(harness.saveCreds).toHaveBeenCalled();
  });
}

function lastStatus(statuses: StatusUpdateLike[]): StatusUpdateLike | undefined {
  return statuses[statuses.length - 1];
}

beforeEach(() => {
  vi.clearAllMocks();
  harness.handlers.clear();
  harness.makeOptions.length = 0;
  harness.ws = null;
  harness.nativeRefreshHandler = false;
  harness.credsState.creds.advSecretKey = "OLD-ADV-SECRET";
  harness.credsState.creds.me = null;
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("WhatsApp companion registration refresh", () => {
  it("rotates the adv secret, acks, and re-renders the same QR ref", async () => {
    const { statuses } = await startAdapter();
    await fireQr("REF-1", "OLD-ADV-SECRET");
    expect(lastStatus(statuses)?.qr_data_url).toContain("OLD-ADV-SECRET");

    await fireRefresh();

    const rotated = harness.credsState.creds.advSecretKey;
    expect(rotated).not.toBe("OLD-ADV-SECRET");
    expect(harness.saveCreds).toHaveBeenCalled();
    const qr = lastStatus(statuses)?.qr_data_url ?? "";
    expect(qr).toContain("REF-1"); // same ref, no server ref consumed
    expect(qr).toContain(rotated);
    expect(qr).not.toContain("OLD-ADV-SECRET");
    expect(harness.sendNode).toHaveBeenCalledWith({
      tag: "ack",
      attrs: { id: "n-1", to: "s.whatsapp.net", class: "notification", type: "companion_reg_refresh" },
    });
  });

  it("renders later QR refreshes with the rotated secret, not Baileys' captured one", async () => {
    const { statuses } = await startAdapter();
    await fireQr("REF-1", "OLD-ADV-SECRET");
    await fireRefresh();
    const rotated = harness.credsState.creds.advSecretKey;

    // Baileys 7.0.0 captures advSecretKey when pair-device arrives, so its
    // next timer-driven QR still advertises the retired secret.
    await fireQr("REF-2", "OLD-ADV-SECRET");

    const qr = lastStatus(statuses)?.qr_data_url ?? "";
    expect(qr).toContain("REF-2");
    expect(qr).toContain(rotated);
    expect(qr).not.toContain("OLD-ADV-SECRET");
  });

  it("accepts the pair-device-rotate-qr child form", async () => {
    await startAdapter();
    await fireQr("REF-1", "OLD-ADV-SECRET");
    await fireRefresh("pair-device-rotate-qr");
    expect(harness.credsState.creds.advSecretKey).not.toBe("OLD-ADV-SECRET");
  });

  it("ignores a notification with neither expected child", async () => {
    await startAdapter();
    await fireQr("REF-1", "OLD-ADV-SECRET");
    const handler = harness.ws?.listeners(REFRESH_EVENT)[0] as ((node: unknown) => void) | undefined;
    handler?.(refreshNotification(undefined));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(harness.credsState.creds.advSecretKey).toBe("OLD-ADV-SECRET");
    expect(harness.saveCreds).not.toHaveBeenCalled();
  });

  it("keeps the secret on an already registered session", async () => {
    const { statuses } = await startAdapter();
    await fireQr("REF-1", "OLD-ADV-SECRET");
    harness.credsState.creds.me = { id: "15550000000@s.whatsapp.net" };
    const handler = harness.ws?.listeners(REFRESH_EVENT)[0] as ((node: unknown) => void) | undefined;
    handler?.(refreshNotification("companion_reg_refresh"));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(harness.credsState.creds.advSecretKey).toBe("OLD-ADV-SECRET");
    expect(lastStatus(statuses)?.qr_data_url).toContain("OLD-ADV-SECRET");
  });

  it("does not register its own handler when Baileys handles the notification", async () => {
    harness.nativeRefreshHandler = true;
    await startAdapter();
    await fireQr("REF-1", "OLD-ADV-SECRET");
    // Only Baileys' own listener is present; the adapter must not add one.
    expect(harness.ws?.listeners(REFRESH_EVENT)).toHaveLength(1);
  });
});
