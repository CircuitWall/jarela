/**
 * Baileys WhatsApp adapter (Multi-Device WebSocket, QR pairing, auth resumed
 * from disk). User-authored `fromMe` messages are forwarded; the bridge's own
 * echoes are suppressed by sent-id tracking. Group updates become synthetic events.
 */

import { randomBytes } from "node:crypto";
import { createRequire } from "node:module";
import {
  bumpRouteLastSeenTs,
  findRoute,
  getBridge,
  getRouteLastSeenTsMap,
} from "@/lib/stores/bridges";
import { ensureWhatsAppAuthDir } from "./modules/whatsapp/auth-state";
import type { ChatInfo, InboundEvent, InboundMessage, StatusUpdate } from "./types";
import type { ContentPart } from "@/lib/tools/runtime/types";
import { storeCanonicalBridgeAttachment } from "./attachment-store";
import { whatsappChatLink } from "./whatsapp-link";
import { errorMessage } from "@/lib/utils/error";
import { createContentCache } from "@/lib/cache/keyed-cache";
import { BaseBridgeAdapter, setBounded } from "./adapter-base";

// Baileys + qrcode are optional peer libs loaded via dynamic import in start()
// and typed loosely here, so a fresh clone still builds without them.
type WASocket = {
  ev: { on: (event: string, handler: (...args: unknown[]) => void) => void };
  user?: { id?: string };
  sendMessage: (
    jid: string,
    content: { text: string },
    options?: { getUrlInfo?: undefined },
  ) => Promise<unknown>;
  sendPresenceUpdate?: (presence: string, jid?: string) => Promise<unknown>;
  presenceSubscribe?: (jid: string) => Promise<unknown>;
  end?: (err: Error | undefined) => void;
  groupFetchAllParticipating?: () => Promise<Record<string, { id: string; subject?: string }>>;
  onWhatsApp?: (...jids: string[]) => Promise<Array<{ jid?: string; exists?: boolean; lid?: string }>>;
  updateMediaMessage?: (msg: unknown) => Promise<unknown>;
  /** Raw-socket emitter; pairing notifications reach it before Baileys' own handlers. */
  ws?: {
    on: (event: string, handler: (node: unknown) => void) => void;
    listenerCount?: (event: string) => number;
  };
  /** The live creds object the socket reads; rotating it here persists via saveCreds. */
  authState?: { creds?: { advSecretKey?: string; me?: { id?: string } | null } };
  sendNode?: (node: unknown) => Promise<unknown>;
};

interface UnsafeBaileys {
  default: (opts: Record<string, unknown>) => WASocket;
  useMultiFileAuthState: (dir: string) => Promise<{ state: unknown; saveCreds: () => Promise<void> }>;
  fetchLatestBaileysVersion: () => Promise<{ version: [number, number, number] }>;
  fetchLatestWaWebVersion?: () => Promise<{ version: [number, number, number] }>;
  DisconnectReason: Record<string, number>;
  downloadMediaMessage: (
    message: unknown,
    type: "buffer" | "stream",
    options: Record<string, unknown>,
    ctx?: { logger?: unknown; reuploadRequest?: (msg: unknown) => Promise<unknown> },
  ) => Promise<Buffer>;
  Browsers: { ubuntu: (browser: string) => [string, string, string] };
}

type QrCode = typeof import("qrcode");

type UpsertMessage = {
  key?: { remoteJid?: string; remoteJidAlt?: string; fromMe?: boolean; id?: string; participant?: string };
  pushName?: string;
  message?: WAMessageContent;
  messageTimestamp?: number | { low?: number };
};

type ContactPayload = {
  id?: string;
  name?: string;
  notify?: string;
  verifiedName?: string;
  phoneNumber?: string;
  lid?: string;
};

type GroupUpdate = {
  id?: string;
  author?: string;
  subject?: string;
  desc?: string;
  announce?: boolean;
  restrict?: boolean;
  ephemeralDuration?: number;
};

type ChatPayload = { id?: string; name?: string; conversationTimestamp?: number };

type LastDisconnect = { error?: { output?: { statusCode?: number }; message?: string } };

/** Bounded ring of ids we sent; WhatsApp echoes them back as `fromMe` upserts. */
const SENT_IDS_MAX = 500;
/** Bounded ring of inbound ids; reconnects replay backlog (`append`) and re-fire `notify`. */
const RECV_IDS_MAX = 2000;
const SYNTHETIC_DEDUPE_TTL_MS = 6 * 60 * 60 * 1000;
const SYNTHETIC_DEDUPE_MAX = 4000;
/** Group metadata bursts right after connect are replay noise; suppress them. */
const SYNTHETIC_BOOT_SUPPRESS_MS = 20_000;
/** Per-attachment cap so a crafted huge file cannot blow the request budget (~11 MB base64). */
const MAX_MEDIA_BYTES = 8 * 1024 * 1024;
const RECONNECT_DELAY_MS = 5_000;
/** JIDs that are valid sendMessage targets: 1:1 phone number, 1:1 LID, or group. */
const CHAT_JID = /@(?:s\.whatsapp\.net|g\.us|lid)$/;

export class WhatsAppBridgeAdapter extends BaseBridgeAdapter {
  // A class member (not a module-level const) so webpack cannot statically
  // resolve the optional legacy package through createRequire.
  private static readonly REQUIRE = createRequire(import.meta.url);

  private sock: WASocket | null = null;
  private stopping = false;
  /** Chats observed since connecting (history sync, chat/contact events, messages). */
  private chats = new Map<string, ChatInfo>();
  /** Paired account's own JID without device suffix; recognizes the self-chat. */
  private selfJid: string | null = null;
  private sentIds = createContentCache<boolean>(SENT_IDS_MAX);
  private recvIds = createContentCache<boolean>(RECV_IDS_MAX);
  /** Synthetic event signature → last seen ms, in insertion (= recency) order. */
  private syntheticEventSeen = new Map<string, number>();
  private suppressSyntheticUntilTs = 0;
  /** Raw pairing QR last emitted by Baileys, re-rendered when the adv secret rotates. */
  private lastPairingQr: string | null = null;

  async start(): Promise<void> {
    if (this.sock) return;
    this.stopping = false;

    let baileys: UnsafeBaileys;
    let qrcode: QrCode;
    try {
      try {
        baileys = (await import("@whiskeysockets/baileys")) as unknown as UnsafeBaileys;
      } catch {
        baileys = WhatsAppBridgeAdapter.REQUIRE("baileys") as UnsafeBaileys;
      }
      qrcode = await import("qrcode");
    } catch (err) {
      const m = errorMessage(err);
      this.pushStatus({
        status: "error",
        error: `Baileys not installed. Install @whiskeysockets/baileys and qrcode. (${m})`,
      });
      throw err;
    }

    const authDir = ensureWhatsAppAuthDir(this.bridge_id);
    const { state, saveCreds } = await baileys.useMultiFileAuthState(authDir);
    const version = await resolveWaVersion(baileys);

    const sock = baileys.default({
      auth: state,
      // An explicit `version: undefined` would override Baileys' bundled default.
      ...(version ? { version } : {}),
      logger: makeSilentLogger(),
      // WhatsApp rejects pairing for unrecognized browser tuples; keep the Baileys-shipped "Chrome".
      browser: baileys.Browsers.ubuntu("Chrome"),
      markOnlineOnConnect: false,
      syncFullHistory: false,
    });
    this.sock = sock;

    sock.ev.on("creds.update", saveCreds);
    const handlers: Record<string, (payload: unknown) => unknown> = {
      "connection.update": (u) => this.handleConnectionUpdate(sock, baileys, qrcode, u),
      "messages.upsert": (p) => this.handleMessageUpsert(sock, baileys, p),
      "messaging-history.set": (p) => this.handleHistorySync(p),
      "chats.upsert": (p) => this.handleChatUpdates(p),
      "chats.update": (p) => this.handleChatUpdates(p),
      "contacts.upsert": (p) => this.handleContactUpdates(p),
      "groups.update": (p) => this.handleGroupUpdates(p),
      "group-participants.update": (p) => this.handleGroupParticipants(p),
    };
    for (const [event, handler] of Object.entries(handlers)) sock.ev.on(event, handler);
    this.watchCompanionRegRefresh(sock, qrcode, saveCreds);
  }

  /**
   * WhatsApp retires an unpaired companion's registration material with a
   * `companion_reg_refresh` notification right after a QR scan. Baileys
   * 7.0.0–7.1.1 neither acks it (the generic ack reads `creds.me.id`, unset
   * before pairing) nor rotates the adv secret the QR advertises, so the phone
   * reports "Couldn't link device" and `pair-success` never arrives. Rotate the
   * secret, ack, and re-render the same ref; once a Baileys release registers
   * its own listener, this one is not added.
   */
  private watchCompanionRegRefresh(
    sock: WASocket,
    qrcode: QrCode,
    saveCreds: () => Promise<void>,
  ): void {
    const ws = sock.ws;
    const event = "CB:notification,type:companion_reg_refresh";
    if (!ws?.on || ws.listenerCount?.(event)) return;
    ws.on(event, (node) => {
      void this.handleCompanionRegRefresh(sock, qrcode, saveCreds, node).catch((err) => {
        console.warn(`[bridge ${this.bridge_id}] companion registration refresh failed:`, errorMessage(err));
      });
    });
  }

  private async handleCompanionRegRefresh(
    sock: WASocket,
    qrcode: QrCode,
    saveCreds: () => Promise<void>,
    raw: unknown,
  ): Promise<void> {
    const node = (raw ?? {}) as {
      attrs?: { id?: string; from?: string; type?: string };
      content?: unknown;
    };
    const children = Array.isArray(node.content)
      ? node.content.map((child) => (child as { tag?: string } | null)?.tag)
      : [];
    // WA Web accepts either child and rejects the notification without one.
    if (!children.includes("companion_reg_refresh") && !children.includes("pair-device-rotate-qr")) return;

    const creds = sock.authState?.creds;
    // A registered (or pending) pairing is verified against its existing adv
    // secret; re-minting it would break the session instead of refreshing one.
    if (!creds || creds.me) return;

    await this.ackNotification(sock, node.attrs);
    // Same construction as initAuthCreds: 32 CSPRNG bytes, base64. The socket
    // holds this same creds object, so later QRs and the saved auth agree.
    creds.advSecretKey = randomBytes(32).toString("base64");
    await saveCreds();

    if (!this.lastPairingQr) return;
    // Re-render the ref already on screen without consuming a server ref: a
    // fresh ref would drain the pool and end the flow with a timeout.
    const payload = withQrAdvSecret(this.lastPairingQr, creds.advSecretKey);
    let qr_data_url = payload;
    try {
      qr_data_url = await qrcode.toDataURL(payload);
    } catch { /* keep raw QR */ }
    this.pushStatus({ status: "pairing", qr_data_url, error: null });
  }

  private async ackNotification(
    sock: WASocket,
    attrs: { id?: string; from?: string; type?: string } | undefined,
  ): Promise<void> {
    if (!sock.sendNode || !attrs?.id || !attrs.from) return;
    try {
      await sock.sendNode({
        tag: "ack",
        attrs: { id: attrs.id, to: attrs.from, class: "notification", type: attrs.type },
      });
    } catch (err) {
      console.warn(`[bridge ${this.bridge_id}] failed to ack companion_reg_refresh:`, errorMessage(err));
    }
  }

  private async handleConnectionUpdate(sock: WASocket, baileys: UnsafeBaileys, qrcode: QrCode, update: unknown) {
    const u = (update ?? {}) as { connection?: string; qr?: string; lastDisconnect?: LastDisconnect };
    if (u.qr) {
      this.lastPairingQr = u.qr;
      // Baileys 7.0.0 captures advSecretKey when pair-device arrives, so a QR
      // emitted after a companion_reg_refresh still advertises the retired
      // secret; render every QR with the current one.
      const advSecret = sock.authState?.creds?.advSecretKey;
      const payload = advSecret ? withQrAdvSecret(u.qr, advSecret) : u.qr;
      // QR encoding failure falls back to the raw string, which the UI can render.
      let qr_data_url = payload;
      try {
        qr_data_url = await qrcode.toDataURL(payload);
      } catch { /* keep raw QR */ }
      this.pushStatus({ status: "pairing", qr_data_url, error: null });
    }
    if (u.connection === "open") this.handleOpen(sock);
    else if (u.connection === "close") this.handleClose(baileys, u.lastDisconnect);
  }

  private handleOpen(sock: WASocket): void {
    const me = sock.user?.id ?? null;
    this.pushStatus({ status: "connected", qr_data_url: null, error: null, paired_id: me });
    // Pin "Message yourself" into the picker so routes can be tested without a second account.
    if (me) {
      this.selfJid = normalizeUserJid(me);
      if (this.selfJid) this.observeChat(this.selfJid, "Yourself", null);
    }
    this.suppressSyntheticUntilTs = Date.now() + SYNTHETIC_BOOT_SUPPRESS_MS;
    void this.refreshChats().catch(() => { /* best-effort */ });
  }

  private handleClose(baileys: UnsafeBaileys, lastDisconnect: LastDisconnect | undefined): void {
    const code = lastDisconnect?.error?.output?.statusCode;
    const reason = lastDisconnect?.error?.message ?? "Connection Closed";
    // Keep the numeric status in `last_error` so terminal rejections stay diagnosable.
    const detail = typeof code === "number" ? `${reason} (${code})` : reason;

    if (this.stopping) {
      this.pushStatus({ status: "disconnected", qr_data_url: null, error: null });
      return;
    }
    const fail = (error: string) => {
      this.pushStatus({ status: "error", qr_data_url: null, error });
      this.sock = null;
    };
    if (code === baileys.DisconnectReason?.loggedOut) {
      fail("Logged out — auth invalidated by remote. Re-pair required.");
      return;
    }
    if (code === 403 || code === 405) {
      // Retrying a rejected client can never succeed and can prolong a temporary block.
      console.error(`[bridge ${this.bridge_id}] terminal connection failure: ${detail}`);
      fail(`Disconnected: ${detail} — WhatsApp rejected this client. Update Jarela and re-pair.`);
      return;
    }
    fail(`Disconnected: ${detail}`);
    setTimeout(() => {
      if (!this.stopping) {
        void this.start().catch((e) => {
          console.error(`[bridge ${this.bridge_id}] reconnect failed:`, e);
        });
      }
    }, RECONNECT_DELAY_MS).unref?.();
  }

  private async handleMessageUpsert(sock: WASocket, baileys: UnsafeBaileys, payload: unknown) {
    const { messages, type } = (payload ?? {}) as { messages?: unknown[]; type?: string };
    // `append` is the backlog replayed after a reconnect; `prepend` (history backfill) is skipped.
    if (type !== "notify" && type !== "append") return;
    // Live `notify` events skip the watermark gate; they may arrive out of order.
    const watermarks = type === "append" ? getRouteLastSeenTsMap(this.bridge_id) : null;
    for (const raw of messages ?? []) {
      await this.handleUpsertMessage(sock, baileys, raw as UpsertMessage, watermarks);
    }
  }

  private async handleUpsertMessage(
    sock: WASocket,
    baileys: UnsafeBaileys,
    m: UpsertMessage,
    watermarks: Map<string, number> | null,
  ): Promise<void> {
    const key = m.key;
    if (!key?.remoteJid) return;
    if (key.fromMe && key.id && this.sentIds.has(key.id)) return;
    if (key.id && this.recvIds.has(key.id)) return;

    const remote_jid = pickRoutableJid(key.remoteJid, key.remoteJidAlt);
    const is_group = remote_jid.endsWith("@g.us");
    const sourceTs = sourceTimestampMs(m.messageTimestamp);
    const timestamp = sourceTs === null ? null : new Date(sourceTs).toISOString();
    const ts = sourceTs ?? Date.now();
    const watermark = watermarks?.get(remote_jid) ?? 0;
    if (watermark > 0 && ts > 0 && ts <= watermark) return;

    // pushName names the sender; only a 1:1 counterpart's pushName labels the chat.
    const chatPushName = is_group || key.fromMe ? null : (m.pushName ?? null);
    this.observeChat(remote_jid, chatPushName, ts);

    const inner = unwrapMessage(m.message);
    const { text, attachments } = await this.extractContent(inner, m, baileys, sock, remote_jid);
    if (!text && attachments.length === 0) return;
    // Mark before invoking the handler so a re-fired upsert cannot slip a duplicate through.
    if (key.id) this.recvIds.set(key.id, true);

    const participant_jid = is_group && key.participant ? normalizeUserJid(key.participant) : null;
    const chat_name = this.chats.get(remote_jid)?.name ?? chatPushName;
    const sender = resolveWhatsAppSender({
      fromMe: key.fromMe === true,
      isGroup: is_group,
      remoteJid: remote_jid,
      participantJid: participant_jid,
      selfJid: this.selfJid,
      pushName: m.pushName ?? null,
      chatName: chat_name,
      participantName: participant_jid ? this.chats.get(participant_jid)?.name ?? null : null,
    });
    await this.deliver({
      remote_jid,
      push_name: m.pushName ?? null,
      chat_name,
      sender_jid: sender.senderJid,
      sender_name: sender.senderName,
      text,
      timestamp,
      attachments: attachments.length ? attachments : undefined,
      message_id: key.id ?? null,
      is_group,
      participant_jid,
      role: key.fromMe ? "user" : "counterpart",
    }, "inbound handler threw");
    // The store bumps with MAX(old, new), so out-of-order appends never roll back.
    if (ts > 0) bumpRouteLastSeenTs(this.bridge_id, remote_jid, ts);
  }

  private async deliver(inbound: InboundMessage, failure: string): Promise<void> {
    if (!this.inboundHandler) return;
    try {
      await this.inboundHandler(inbound);
    } catch (err) {
      console.error(`[bridge ${this.bridge_id}] ${failure}:`, err);
    }
  }

  private handleHistorySync(payload: unknown) {
    const { chats, contacts } = (payload ?? {}) as { chats?: unknown[]; contacts?: unknown[] };
    this.handleChatUpdates(chats ?? []);
    this.handleContactUpdates(contacts ?? []);
  }

  private handleChatUpdates(payload: unknown) {
    for (const c of (payload ?? []) as ChatPayload[]) {
      if (!c.id) continue;
      const ts = c.conversationTimestamp ? c.conversationTimestamp * 1000 : null;
      this.observeChat(c.id, c.name ?? null, ts);
    }
  }

  private handleContactUpdates(payload: unknown) {
    for (const ct of (payload ?? []) as ContactPayload[]) {
      const chatJid = pickContactChatJid(ct);
      if (!chatJid) continue;
      this.observeChat(chatJid, [ct.name, ct.verifiedName, ct.notify].find((n) => n?.trim()) ?? null, null);
    }
  }

  private async handleGroupUpdates(payload: unknown) {
    for (const g of (payload ?? []) as GroupUpdate[]) {
      if (!g.id?.endsWith("@g.us")) continue;
      if (typeof g.subject === "string" && g.subject.trim().length > 0) {
        this.observeChat(g.id, g.subject.trim(), null);
      }
      const actorJid = normalizeUserJid(g.author ?? "");
      const actor = actorJid ? this.displayNameForJid(actorJid) : "A participant";
      for (const [subtype, sentence] of groupProfileChanges(g, actor)) {
        await this.emitSyntheticEvent(g.id, { type: "group_profile_update", subtype }, sentence, actorJid);
      }
    }
  }

  private async handleGroupParticipants(payload: unknown) {
    const u = (payload ?? {}) as { id?: string; author?: string; participants?: unknown[]; action?: string };
    if (!u.id?.endsWith("@g.us")) return;
    const participants = (u.participants ?? [])
      .map((id) => normalizeUserJid(id))
      .filter((id): id is string => !!id);
    if (participants.length === 0) return;

    const actorJid = normalizeUserJid(u.author ?? "");
    const actor = actorJid ? this.displayNameForJid(actorJid) : "A participant";
    const targets = humanList(participants.map((jid) => this.displayNameForJid(jid)), 4);
    const action = u.action ?? "update";
    await this.emitSyntheticEvent(u.id, {
      type: "group_participants_update",
      subtype: action,
    }, participantSentence(action, actor, targets), actorJid);
  }

  async stop(): Promise<void> {
    this.stopping = true;
    const sock = this.sock;
    this.sock = null;
    this.chats.clear();
    this.selfJid = null;
    this.sentIds.clear();
    this.recvIds.clear();
    this.syntheticEventSeen.clear();
    this.suppressSyntheticUntilTs = 0;
    this.lastPairingQr = null;
    if (!sock) return;
    try {
      // `end()` closes the socket and keeps creds; logout() would wipe server-side auth.
      sock.end?.(undefined);
    } catch { /* ignore */ }
    this.pushStatus({ status: "disconnected", qr_data_url: null, error: null });
  }

  chatLink(remote_jid: string): string | null {
    return whatsappChatLink(remote_jid);
  }

  async sendText(remote_jid: string, text: string): Promise<void> {
    // Silent-mode guard re-checked here so no caller holding the adapter can bypass it.
    const route = findRoute(this.bridge_id, remote_jid);
    if (route?.silent_mode === 1) {
      console.warn(
        `[bridge ${this.bridge_id}] sendText blocked: route ${route.id} (${remote_jid}) is in silent_mode`,
      );
      return;
    }
    const sock = this.sock;
    if (!sock) throw new Error("Bridge not connected");
    // Security: getUrlInfo undefined stops Baileys fetching link previews (SSRF/loopback risk).
    const result = await sock.sendMessage(remote_jid, { text }, { getUrlInfo: undefined });
    const sentId = (result as { key?: { id?: string } } | null | undefined)?.key?.id;
    if (sentId && !this.sentIds.has(sentId)) this.sentIds.set(sentId, true);
  }

  private displayNameForJid(jid: string): string {
    return this.chats.get(jid)?.name ?? jid;
  }

  private async emitSyntheticEvent(
    remote_jid: string,
    event: InboundEvent,
    text: string,
    actorJid: string | null,
  ): Promise<void> {
    const bridge = getBridge(this.bridge_id);
    if (!bridge) return;
    if (event.type === "group_profile_update" && bridge.forward_group_profile_updates !== 1) return;
    if (event.type === "group_participants_update" && bridge.forward_group_participants_updates !== 1) return;
    if (this.shouldSuppressSyntheticEvent(remote_jid, event, text, actorJid)) return;

    await this.deliver({
      remote_jid,
      push_name: null,
      chat_name: this.chats.get(remote_jid)?.name ?? null,
      sender_jid: actorJid ?? remote_jid,
      sender_name: actorJid ? this.displayNameForJid(actorJid) : "System",
      text,
      timestamp: null,
      attachments: undefined,
      message_id: null,
      is_group: remote_jid.endsWith("@g.us"),
      participant_jid: actorJid,
      role: "counterpart",
      event,
    }, "synthetic inbound handler threw");
  }

  private shouldSuppressSyntheticEvent(
    remote_jid: string,
    event: InboundEvent,
    text: string,
    actorJid: string | null,
  ): boolean {
    const nowTs = Date.now();
    const normalizedText = text.replace(/\s+/g, " ").trim().toLowerCase().slice(0, 512);
    const key = [remote_jid, event.type, event.subtype, actorJid ?? "", normalizedText].join("|");

    const seenAt = this.syntheticEventSeen.get(key);
    if (typeof seenAt === "number" && (nowTs - seenAt) < SYNTHETIC_DEDUPE_TTL_MS) return true;

    setBounded(this.syntheticEventSeen, key, nowTs, SYNTHETIC_DEDUPE_MAX);
    for (const [seenKey, ts] of this.syntheticEventSeen) {
      if (nowTs - ts < SYNTHETIC_DEDUPE_TTL_MS) break;
      this.syntheticEventSeen.delete(seenKey);
    }
    // During the post-connect burst, record signatures but suppress delivery.
    return nowTs < this.suppressSyntheticUntilTs;
  }

  async sendTyping(remote_jid: string, typing: boolean): Promise<void> {
    // Composing is outbound too: suppress it on silent_mode routes.
    if (typing) {
      const route = findRoute(this.bridge_id, remote_jid);
      if (route?.silent_mode === 1) return;
    }
    const sock = this.sock;
    if (!sock?.sendPresenceUpdate) return;
    try {
      if (typing && sock.presenceSubscribe) {
        await sock.presenceSubscribe(remote_jid).catch(() => { /* best-effort */ });
      }
      await sock.sendPresenceUpdate(typing ? "composing" : "paused", remote_jid);
    } catch (err) {
      console.warn(`[bridge ${this.bridge_id}] sendPresenceUpdate failed:`, err);
    }
  }

  /** Routable chats, newest activity first; never-seen chats last, by name. */
  listChats(): ChatInfo[] {
    return [...this.chats.values()]
      .filter((c) => CHAT_JID.test(c.remote_jid))
      .sort((a, b) => {
        const ta = a.last_message_at ?? 0;
        const tb = b.last_message_at ?? 0;
        if (ta !== tb) return tb - ta;
        return (a.name ?? a.remote_jid).localeCompare(b.name ?? b.remote_jid);
      });
  }

  async refreshChats(): Promise<void> {
    const sock = this.sock;
    if (!sock?.groupFetchAllParticipating) return;
    try {
      const groups = await sock.groupFetchAllParticipating();
      for (const g of Object.values(groups)) {
        if (!g?.id) continue;
        this.observeChat(g.id, g.subject ?? null, null);
      }
    } catch (err) {
      console.warn(`[bridge ${this.bridge_id}] groupFetchAllParticipating failed:`, err);
    }
  }

  async lookupChat(input: string): Promise<ChatInfo | null> {
    const sock = this.sock;
    if (!sock?.onWhatsApp) return null;
    const digits = normalizePhoneDigits(input);
    if (digits.length < 6) return null; // refuse obviously-bogus short numbers
    try {
      const results = await sock.onWhatsApp(digits);
      const hit = results?.find((r) => r?.exists && r.jid);
      if (!hit?.jid) return null;
      this.observeChat(hit.jid, null, null);
      return {
        remote_jid: hit.jid,
        name: null,
        is_group: hit.jid.endsWith("@g.us"),
        last_message_at: null,
      };
    } catch (err) {
      console.warn(`[bridge ${this.bridge_id}] onWhatsApp lookup failed:`, err);
      return null;
    }
  }

  /**
   * Turn one inbound message into a text body plus canonical attachment
   * references. Each download is independent, so one failure keeps the
   * caption and the other parts; an empty result makes the caller drop it.
   */
  private async extractContent(
    inner: WAMessageContent | undefined,
    rawMessage: unknown,
    baileys: UnsafeBaileys,
    sock: WASocket,
    remote_jid: string,
  ): Promise<{ text: string; attachments: ContentPart[] }> {
    const attachments: ContentPart[] = [];
    let text =
      inner?.conversation
      ?? inner?.extendedTextMessage?.text
      ?? inner?.imageMessage?.caption
      ?? inner?.videoMessage?.caption
      ?? inner?.documentMessage?.caption
      ?? "";
    if (!inner) return { text, attachments };
    const append = (line: string) => {
      text = text ? `${text}\n${line}` : line;
    };

    const messageId = (rawMessage as { key?: { id?: string } })?.key?.id ?? null;
    for (const part of mediaParts(inner, messageId)) {
      if (!part.message) continue;
      const buf = await this.downloadMedia(baileys, sock, rawMessage, part.downloadLabel, remote_jid);
      if (!buf) continue;
      const mime = sanitizeMediaType(part.message.mimetype, part.kind, part.fallback);
      const filename = part.filename(mime);
      try {
        const ref = await storeCanonicalBridgeAttachment({ filename, media_type: mime, buffer: buf });
        attachments.push(ref);
        const sizeKb = Math.max(1, Math.round(buf.length / 1024));
        // Describe the file by the store's sanitized name; sender names can carry newlines.
        const shownName = oneLine(("filename" in ref && ref.filename) || filename);
        append(`[Attached ${part.label}: ${shownName} (${mime}, ${sizeKb} KB); retained as a Jarela file reference.]`);
      } catch (err) {
        console.warn(`[bridge ${this.bridge_id}] failed to spill ${part.label} from ${remote_jid}: ${errorMessage(err)}`);
      }
    }
    for (const line of inlinePayloadLines(inner)) append(line);
    return { text, attachments };
  }

  /** Download one media payload; Baileys needs the outer upsert message (`key` + `message`). */
  private async downloadMedia(
    baileys: UnsafeBaileys,
    sock: WASocket,
    rawMessage: unknown,
    label: string,
    remote_jid: string,
  ): Promise<Buffer | null> {
    try {
      const buf = await baileys.downloadMediaMessage(rawMessage, "buffer", {}, {
        logger: makeSilentLogger(),
        reuploadRequest: sock.updateMediaMessage?.bind(sock),
      });
      if (!buf || buf.length === 0) return null;
      if (buf.length > MAX_MEDIA_BYTES) {
        console.warn(
          `[bridge ${this.bridge_id}] dropped oversize ${label} (${buf.length} bytes) from ${remote_jid}`,
        );
        return null;
      }
      return buf;
    } catch (err) {
      console.warn(`[bridge ${this.bridge_id}] ${label} download failed for ${remote_jid}: ${errorMessage(err)}`);
      return null;
    }
  }

  private observeChat(remote_jid: string, name: string | null, ts: number | null): void {
    if (!remote_jid) return;
    const existing = this.chats.get(remote_jid);
    // Latest name wins, but never overwrite a known name with a blank one.
    const nextName = name?.trim() || existing?.name || null;
    const nextTs = ts && (!existing?.last_message_at || ts > existing.last_message_at)
      ? ts
      : existing?.last_message_at ?? null;
    this.chats.set(remote_jid, {
      remote_jid,
      name: nextName,
      is_group: remote_jid.endsWith("@g.us"),
      last_message_at: nextTs,
    });
  }

  private pushStatus(u: StatusUpdate): void {
    this.statusHandler?.(u);
  }
}

/**
 * Prefer WhatsApp's live web revision: Baileys' GitHub constant lags and a
 * stale revision is rejected with 405 before any QR. Falls back to that
 * constant, then to the bundled default (undefined).
 */
async function resolveWaVersion(baileys: UnsafeBaileys): Promise<[number, number, number] | undefined> {
  try {
    const fetchLive = baileys.fetchLatestWaWebVersion ?? baileys.fetchLatestBaileysVersion;
    return (await fetchLive()).version;
  } catch {
    try {
      return (await baileys.fetchLatestBaileysVersion()).version;
    } catch {
      return undefined;
    }
  }
}

/** Source timestamp in ms, or null when the platform gave none usable. */
function sourceTimestampMs(raw: number | { low?: number } | undefined): number | null {
  const ms = (typeof raw === "number" ? raw : raw?.low ?? 0) * 1000;
  const time = new Date(ms).getTime();
  return ms > 0 && Number.isFinite(time) ? time : null;
}

interface MediaPart {
  message: { mimetype?: string } | undefined;
  kind: MediaKind;
  fallback: string;
  downloadLabel: string;
  label: string;
  filename: (mime: string) => string;
}

function mediaParts(inner: WAMessageContent, messageId: string | null): MediaPart[] {
  const stem = () => messageId ?? Date.now();
  const isVoice = !!inner.audioMessage?.ptt;
  return [
    {
      message: inner.imageMessage, kind: "image", fallback: "image/jpeg",
      downloadLabel: "image", label: "image",
      filename: (mime) => `image-${stem()}.${mime.split("/")[1] ?? "bin"}`,
    },
    {
      message: inner.stickerMessage, kind: "image", fallback: "image/webp",
      downloadLabel: "sticker", label: "sticker",
      filename: () => `sticker-${stem()}.webp`,
    },
    {
      message: inner.audioMessage, kind: "audio", fallback: "audio/ogg",
      downloadLabel: isVoice ? "voice" : "audio", label: isVoice ? "voice note" : "audio",
      filename: (mime) => `${isVoice ? "voice-note" : "audio"}-${stem()}.${mime.split("/")[1]?.replace(/^x-/, "") ?? "ogg"}`,
    },
    {
      message: inner.videoMessage, kind: "video", fallback: "video/mp4",
      downloadLabel: "video", label: "video",
      filename: (mime) => `video-${stem()}.${mime.split("/")[1] ?? "mp4"}`,
    },
    {
      message: inner.documentMessage, kind: "document", fallback: "application/octet-stream",
      downloadLabel: "document", label: "document",
      filename: () => inner.documentMessage?.fileName || inner.documentMessage?.title || `document-${stem()}`,
    },
  ];
}

/** Locations and contact cards flattened into text lines. */
function inlinePayloadLines(inner: WAMessageContent): string[] {
  const lines: string[] = [];
  if (inner.locationMessage) {
    const { degreesLatitude, degreesLongitude, name, address } = inner.locationMessage;
    const parts = [`lat=${degreesLatitude ?? "?"}`, `lng=${degreesLongitude ?? "?"}`];
    if (name) parts.push(`name=${JSON.stringify(oneLine(name))}`);
    if (address) parts.push(`address=${JSON.stringify(oneLine(address))}`);
    lines.push(`[location: ${parts.join(" ")}]`);
  }
  if (inner.liveLocationMessage) {
    const { degreesLatitude, degreesLongitude } = inner.liveLocationMessage;
    lines.push(`[live-location: lat=${degreesLatitude ?? "?"} lng=${degreesLongitude ?? "?"}]`);
  }
  if (inner.contactMessage) {
    const name = oneLine(inner.contactMessage.displayName ?? "") || "unknown";
    lines.push(`[contact: ${name}]\n${stripVcardBinary(inner.contactMessage.vcard ?? "")}`);
  }
  if (inner.contactsArrayMessage) {
    const names = (inner.contactsArrayMessage.contacts ?? [])
      .map((c) => oneLine(c?.displayName ?? "") || "unknown")
      .join(", ");
    lines.push(`[contacts: ${names}]`);
  }
  return lines;
}

/** Group profile/settings changes as `[subtype, sentence]` pairs, in emission order. */
function groupProfileChanges(g: GroupUpdate, actor: string): Array<[string, string]> {
  const changes: Array<[string, string]> = [];
  if (typeof g.subject === "string") {
    const subject = g.subject.trim();
    changes.push(["subject", `${actor} changed the group subject${subject ? ` to "${subject}"` : ""}.`]);
  }
  if (typeof g.desc === "string") {
    const summary = g.desc.trim();
    changes.push(["description", `${actor} updated the group description${summary ? `: "${summary}"` : ""}.`]);
  }
  if (typeof g.announce === "boolean") {
    changes.push(["announce", g.announce
      ? `${actor} set the group to admins-only posting.`
      : `${actor} allowed all members to post messages.`]);
  }
  if (typeof g.restrict === "boolean") {
    changes.push(["restrict", g.restrict
      ? `${actor} restricted group info edits to admins.`
      : `${actor} allowed all members to edit group info.`]);
  }
  if (typeof g.ephemeralDuration === "number") {
    const mode = g.ephemeralDuration > 0
      ? `enabled disappearing messages (${g.ephemeralDuration}s).`
      : "disabled disappearing messages.";
    changes.push(["ephemeral", `${actor} ${mode}`]);
  }
  return changes;
}

function participantSentence(action: string, actor: string, targets: string): string {
  switch (action) {
    case "add":
      return `${actor} added ${targets} to the group.`;
    case "remove":
      return `${actor} removed ${targets} from the group.`;
    case "promote":
      return `${actor} promoted ${targets} to admin.`;
    case "demote":
      return `${actor} demoted ${targets} from admin.`;
    default:
      return `${actor} updated group participants (${action}): ${targets}.`;
  }
}

export function oneLine(value: string): string {
  return value.replace(/[\s\u0085\u2028\u2029]+/g, " ").trim();
}

/**
 * Drop base64 vCard properties (photos, logos, keys) and their folded
 * continuation lines (RFC 6350 §3.2); keep the readable fields.
 */
export function stripVcardBinary(vcard: string): string {
  const out: string[] = [];
  let skipping = false;
  for (const line of vcard.split(/\r\n|\r|\n/)) {
    if (/^[ \t]/.test(line)) {
      if (!skipping) out.push(line);
      continue;
    }
    skipping = /^(?:[\w-]+\.)?(?:PHOTO|LOGO|SOUND|KEY)[;:]/i.test(line);
    if (!skipping) out.push(line);
  }
  return out.join("\n").trim();
}

// Minimal pino-compatible silent logger; Baileys chains `logger.child()`.
function makeSilentLogger(): unknown {
  const noop = () => { /* no-op */ };
  const self: Record<string, unknown> = {
    level: "silent",
    trace: noop, debug: noop, info: noop, warn: noop, error: noop, fatal: noop,
  };
  self.child = () => self;
  return self;
}

type MediaKind = "image" | "audio" | "video" | "document";

// Security: sender-claimed mimetypes are pinned to a per-kind allowlist so a
// hostile type never reaches the chat UI or a provider call.
const MEDIA_TYPE_ALLOWLIST: Record<MediaKind, ReadonlySet<string>> = {
  image: new Set(["image/jpeg", "image/png", "image/webp", "image/gif", "image/heic", "image/heif"]),
  audio: new Set(["audio/ogg", "audio/mpeg", "audio/mp4", "audio/aac", "audio/webm", "audio/wav", "audio/x-wav", "audio/3gpp"]),
  video: new Set(["video/mp4", "video/webm", "video/quicktime", "video/3gpp"]),
  document: new Set([
    "application/octet-stream", "application/pdf", "application/zip", "application/json", "application/xml",
    "application/msword", "application/vnd.ms-excel", "application/vnd.ms-powerpoint",
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    "application/vnd.openxmlformats-officedocument.presentationml.presentation",
    "text/plain", "text/csv", "text/markdown", "text/html",
  ]),
};

export function sanitizeMediaType(raw: string | undefined, kind: MediaKind, fallback: string): string {
  if (!raw || typeof raw !== "string") return fallback;
  const base = raw.split(";")[0].trim().toLowerCase();
  // Only a bare RFC 6838 type/subtype is considered.
  if (!/^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/.test(base)) return fallback;
  return MEDIA_TYPE_ALLOWLIST[kind].has(base) ? base : fallback;
}

/** Subset of Baileys' WAMessageContent, including the envelope wrappers `unwrapMessage` collapses. */
export type WAMessageContent = {
  conversation?: string;
  extendedTextMessage?: { text?: string };
  stickerMessage?: { mimetype?: string; isAnimated?: boolean };
  audioMessage?: { mimetype?: string; ptt?: boolean; seconds?: number };
  videoMessage?: { caption?: string; mimetype?: string; seconds?: number };
  documentMessage?: { caption?: string; fileName?: string; title?: string; mimetype?: string };
  locationMessage?: { degreesLatitude?: number; degreesLongitude?: number; name?: string; address?: string };
  liveLocationMessage?: { degreesLatitude?: number; degreesLongitude?: number; caption?: string };
  contactMessage?: { displayName?: string; vcard?: string };
  contactsArrayMessage?: { contacts?: Array<{ displayName?: string; vcard?: string }> };
  imageMessage?: { caption?: string; mimetype?: string };
  viewOnceMessage?: { message?: WAMessageContent };
  viewOnceMessageV2?: { message?: WAMessageContent };
  viewOnceMessageV2Extension?: { message?: WAMessageContent };
  ephemeralMessage?: { message?: WAMessageContent };
  documentWithCaptionMessage?: { message?: WAMessageContent };
};

/** Collapse view-once / ephemeral / caption envelopes (bounded recursion, depth 5). */
export function unwrapMessage(msg: WAMessageContent | undefined, depth = 0): WAMessageContent | undefined {
  if (!msg || depth > 5) return msg;
  const wrapped = msg.ephemeralMessage?.message
    ?? msg.viewOnceMessage?.message
    ?? msg.viewOnceMessageV2?.message
    ?? msg.viewOnceMessageV2Extension?.message
    ?? msg.documentWithCaptionMessage?.message;
  return wrapped ? unwrapMessage(wrapped, depth + 1) : msg;
}

/** Digits only: WhatsApp ids are country code + number without separators. */
export function normalizePhoneDigits(input: string): string {
  return input.replace(/\D+/g, "");
}

/**
 * Rewrite a Baileys pairing QR (`https://wa.me/settings/linked_devices#ref,
 * noise,identity,adv,platform`) with a rotated adv secret, keeping the ref and
 * keys so the code on screen stays scannable without spending another ref.
 */
export function withQrAdvSecret(qr: string, advSecret: string): string {
  const hash = qr.indexOf("#");
  if (hash < 0) return qr;
  const fields = qr.slice(hash + 1).split(",");
  if (fields.length < 5) return qr;
  fields[3] = advSecret;
  return `${qr.slice(0, hash + 1)}${fields.join(",")}`;
}

/**
 * Prefer the routable form (`@s.whatsapp.net` / `@g.us`) over `@lid`: saved
 * routes use it, so an `@lid` inbound would otherwise never match.
 */
export function pickRoutableJid(primary: string, alt: string | undefined): string {
  const isRoutable = (j: string | undefined) =>
    !!j && (j.endsWith("@s.whatsapp.net") || j.endsWith("@g.us"));
  if (isRoutable(primary)) return primary;
  if (isRoutable(alt)) return alt!;
  return primary;
}

export function resolveWhatsAppSender(input: {
  fromMe: boolean;
  isGroup: boolean;
  remoteJid: string;
  participantJid: string | null;
  selfJid: string | null;
  pushName: string | null;
  chatName: string | null;
  participantName: string | null;
}): { senderJid: string; senderName: string } {
  // Blank display names count as missing so the fallbacks still apply.
  const named = (...names: Array<string | null>) => names.find((n) => !!n && n.trim().length > 0)?.trim();
  if (input.fromMe) {
    return { senderJid: input.selfJid ?? "me", senderName: "You" };
  }
  if (input.isGroup) {
    const senderJid = input.participantJid ?? input.remoteJid;
    return { senderJid, senderName: named(input.participantName, input.pushName) ?? senderJid };
  }
  return {
    senderJid: input.remoteJid,
    senderName: named(input.pushName, input.chatName) ?? input.remoteJid,
  };
}

/**
 * Chat JID for a Baileys v7 `Contact`: prefer the phone-number form so it
 * matches PN-keyed routes, else a routable `id` (PN, group, or LID). Returns
 * null for broadcast/status or malformed ids.
 */
export function pickContactChatJid(ct: { id?: string; phoneNumber?: string; lid?: string }): string | null {
  if (ct.phoneNumber && ct.phoneNumber.endsWith("@s.whatsapp.net")) return ct.phoneNumber;
  return ct.id && CHAT_JID.test(ct.id) ? ct.id : null;
}

/**
 * Strip a device suffix (`:NN`) so the JID is routable, and map the legacy
 * `@c.us` host to `@s.whatsapp.net`. Returns null for malformed input.
 */
export function normalizeUserJid(id: unknown): string | null {
  if (typeof id !== "string") return null;
  const at = id.indexOf("@");
  if (at < 0) return null;
  const user = id.slice(0, at).split(":")[0];
  const host = id.slice(at + 1);
  if (!user || !host) return null;
  return `${user}@${host === "c.us" ? "s.whatsapp.net" : host}`;
}

export function humanList(items: string[], max: number): string {
  const clean = items.filter((s) => s && s.trim().length > 0);
  if (clean.length === 0) return "(none)";
  if (clean.length <= max) return clean.join(", ");
  return `${clean.slice(0, max).join(", ")}, and ${clean.length - max} more`;
}
