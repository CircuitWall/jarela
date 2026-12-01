/**
 * BridgeAdapter — protocol contract every channel implementation must satisfy.
 *
 * The runtime (`lib/bridges/runtime.ts`) owns the lifecycle (start/stop on
 * boot, on enable/disable, on re-pair); the dispatcher (`lib/bridges/dispatcher.ts`)
 * owns the inbound flow (resolve route → run agent → send reply). Concrete
 * adapters (WhatsApp via Baileys today; future Telegram/Slack/Discord)
 * implement this interface.
 *
 * The interface keeps concrete channels (WhatsApp, the inbound-only
 * system-events bridge) out of `dispatcher.ts` and `runtime.ts`.
 */

import type { ContentPart } from "@/lib/tools/runtime/types";
import type { BridgeModuleInfo } from "@/api/types";
import type { MessageRole } from "./message-role";

export type BridgeStatus = "disconnected" | "pairing" | "connected" | "error";

export type InboundEventType =
  | "group_profile_update"
  | "group_participants_update";

export interface InboundEvent {
  type: InboundEventType;
  /** Adapter-supplied subtype, e.g. "subject", "description", "announce", "add", "promote". */
  subtype: string;
}

/**
 * Per-delivery callback target for the `webhook` bridge. The HTTP receiver
 * reads it from the delivery's `X-Jarela-Reply-Url`, `X-Jarela-Reply-Token`,
 * and `X-Jarela-Device-Name` headers; the adapter holds it in memory keyed
 * by remote id. It is transport metadata only — never persisted, logged, or
 * placed in the agent prompt.
 */
export interface WebhookReplyTarget {
  /** Validated loopback http(s) URL that receives reply and typing POSTs. */
  url: string;
  /** Optional bearer token sent verbatim on every reply/typing POST. */
  token?: string | null;
  /** Optional paired-device label used as the sender name in the prompt and chat card. */
  deviceName?: string | null;
}

/**
 * A validated inbound event delivered over the webhook bridge. An external
 * system POSTs this shape to the bridge's webhook endpoint; `type` is the
 * routing key (matched against the bridge's routes), `data` is the payload
 * the agent receives as JSON text, `role` lets the sender label who authored
 * the event, and `id` is an optional sender-assigned delivery id used to
 * drop replayed deliveries.
 */
export interface WebhookEvent {
  /** Routing key matched against bridge routes (exact id, comma list, or `*`). */
  type: string;
  /** Structured payload; serialized into the agent prompt as JSON text. */
  data: Record<string, unknown>;
  /** Who authored the event from the agent's perspective. Defaults to "system". */
  role?: MessageRole;
  /** Optional sender-assigned delivery id used to de-duplicate replays. */
  id?: string | null;
  /**
   * In-memory reply target supplied by the transport. Present only when the
   * sender expects the agent to answer; a routed delivery without it clears
   * the chat's stored target and sends nothing back. Never persisted or
   * included in the prompt.
   */
  reply?: WebhookReplyTarget | null;
}

/** Outcome of one webhook delivery attempt. */
export interface WebhookDeliveryResult {
  /** The event passed validation and reached a running adapter. */
  accepted: boolean;
  /** The delivery id matched a recent event, so nothing was dispatched. */
  duplicate: boolean;
  /** A route matched and the inbound handler was invoked (fire-and-forget). */
  routed: boolean;
}

export interface InboundMessage {
  /** The remote chat identifier the adapter speaks (Baileys JID for WhatsApp). */
  remote_jid: string;
  /** Best-effort human-readable label captured at receive time (push_name, contact display, etc.). */
  push_name: string | null;
  /** Best-effort chat label (group subject for groups, contact/display name for DMs). */
  chat_name: string | null;
  /**
   * Authoritative sender JID for this message. For 1:1 fromMe messages this
   * is the paired account, not the chat/contact JID.
   */
  sender_jid?: string | null;
  /** Best-effort sender display name for this specific inbound message. */
  sender_name: string | null;
  /** Plain text body (or media caption for messages whose payload is an image). */
  text: string;
  /** Source message timestamp in ISO-8601 format, when provided by the platform. */
  timestamp: string | null;
  /**
   * Multi-modal attachments captured by the adapter (currently: WhatsApp
   * image messages, downloaded and base64-encoded). Forwarded to the agent
   * via the LLM's standard image input path. Empty/undefined for text-only
   * messages and for adapters that don't support media.
   */
  attachments?: ContentPart[];
  /** Adapter-specific message id (used for de-dup on adapter restart). */
  message_id: string | null;
  /** Whether the chat is a group (informational only — routing is by JID either way). */
  is_group: boolean;
  /**
    * Legacy group participant JID (Baileys `key.participant`, normalized).
    * New adapters should set `sender_jid` for every message and may set this
    * only for group compatibility.
   */
  participant_jid: string | null;
  /**
   * Who sent this message from the agent's perspective. Adapters map
   * their platform-specific "who sent this" signal onto a `MessageRole`
   * so the dispatcher's framing logic (`formatBridgePrompt`) is uniform
   * across every bridge — see `lib/bridges/message-role.ts` for the
   * semantics.
   *
   * For WhatsApp: `key.fromMe && !echo` → "user", otherwise "counterpart".
   * (Adapter-side echo filtering means "agent" should never appear.)
   */
  role: MessageRole;
  /**
   * Optional non-chat event metadata. Present when the adapter forwards a
   * platform/system update (group subject change, participant promotion, …)
   * instead of a regular user-authored chat message.
   */
  event?: InboundEvent;
}

export interface StatusUpdate {
  status: BridgeStatus;
  /** Base64 data URL when status='pairing' (and the adapter has produced a fresh QR). */
  qr_data_url?: string | null;
  /** Human-readable error when status='error'. */
  error?: string | null;
  /** Remote-account identifier once paired (e.g. WhatsApp phone JID, "+15551234@s.whatsapp.net"). */
  paired_id?: string | null;
}

export type InboundHandler = (msg: InboundMessage) => void | Promise<void>;
export type StatusHandler = (update: StatusUpdate) => void;

/**
 * One chat known to the adapter. Populated from history sync, observed
 * inbound messages, and on-demand group metadata fetches. Used to power the
 * chat-picker in the UI so users don't have to know their JIDs.
 */
export interface ChatInfo {
  remote_jid: string;
  /** Best-effort name (contact display name, group subject, or push_name fallback). */
  name: string | null;
  is_group: boolean;
  /** Unix ms of last observed activity (for ordering). null = never seen a message. */
  last_message_at: number | null;
}

export interface BridgeAdapter {
  /** Bridge row id (so handlers can correlate). */
  readonly bridge_id: string;
  /** Idempotent — calling twice is a no-op. */
  start(): Promise<void>;
  /** Idempotent — calling twice is a no-op. Releases the underlying connection. */
  stop(): Promise<void>;
  /** Send a plain-text reply on this channel. Throws on transport error. */
  sendText(remote_jid: string, text: string): Promise<void>;
  /**
   * Show/hide a "typing…" indicator on the channel while the agent is
   * processing the message. Best-effort — adapters whose transports
   * don't support presence may no-op. Errors are swallowed by the caller.
   */
  sendTyping(remote_jid: string, typing: boolean): Promise<void>;
  /** Register handlers. Must be called BEFORE start(). */
  onInboundMessage(handler: InboundHandler): void;
  onStatusChange(handler: StatusHandler): void;
  /**
   * Snapshot of chats the adapter has observed since connecting. Returns
   * an empty array if the adapter isn't connected or hasn't synced yet.
   */
  listChats?(): ChatInfo[];
  /**
   * Refresh the chat list on demand (e.g. fetch group metadata). Optional —
   * adapters that have no out-of-band way to enumerate chats may no-op.
   */
  refreshChats?(): Promise<void>;
  /**
   * Verify a freeform user input (typically a phone number) maps to a
   * chat on this channel and return its ChatInfo. Returns null if the
   * input doesn't resolve to a real account. Used by the UI's "find by
   * phone" search so users can route to a 1:1 chat that hasn't synced
   * via history yet.
   */
  lookupChat?(input: string): Promise<ChatInfo | null>;
  /**
   * Public https link that opens this chat in the platform's own app, or
   * null when the platform has no permalink for it (e.g. WhatsApp groups).
   * The dispatcher stamps it on the agent prompt so replies can link back.
   */
  chatLink?(remote_jid: string): string | null;
}

/**
 * Optional adapter extension for HTTP-delivered push channels (the `webhook`
 * module). `deliverWebhookEvent` is called from the HTTP receiver, not from
 * a platform event loop: it validates the delivery against the route table
 * and reports accepted/duplicate/routed without awaiting the agent run, so
 * the caller returns as soon as the event is handed to the dispatcher.
 */
export interface InboundWebhookAdapter extends BridgeAdapter {
  deliverWebhookEvent(event: WebhookEvent): Promise<WebhookDeliveryResult>;
}

export interface BridgeModule extends BridgeModuleInfo {
  createAdapter(bridgeId: string): BridgeAdapter;
  removeAuth(bridgeId: string): void | Promise<void>;
}
