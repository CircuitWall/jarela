// The channel contract; runtime.ts owns the lifecycle and dispatcher.ts the inbound flow.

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
 * Per-delivery callback target for the `webhook` bridge, read from the
 * `X-Jarela-Reply-*` / `X-Jarela-Device-Name` headers. Transport metadata
 * only: held in memory, never persisted, logged, or prompted.
 */
export interface WebhookReplyTarget {
  /** Validated loopback http(s) URL that receives reply and typing POSTs. */
  url: string;
  /** Bearer token sent verbatim on every reply/typing POST. */
  token?: string | null;
  /** Sender name shown in the prompt and chat card. */
  deviceName?: string | null;
}

/** A validated inbound event POSTed to the webhook bridge endpoint. */
export interface WebhookEvent {
  /** Routing key matched against bridge routes (exact id, comma list, or `*`). */
  type: string;
  /** Structured payload; serialized into the agent prompt as JSON text. */
  data: Record<string, unknown>;
  /** Who authored the event from the agent's perspective. Defaults to "system". */
  role?: MessageRole;
  /** Optional sender-assigned delivery id used to de-duplicate replays. */
  id?: string | null;
  /** In-memory reply target; absent when the sender expects no answer. */
  reply?: WebhookReplyTarget | null;
}

/** Outcome of one delivery: reached a running adapter / replayed id / routed to the dispatcher. */
export interface WebhookDeliveryResult {
  accepted: boolean;
  duplicate: boolean;
  routed: boolean;
}

export interface InboundMessage {
  /** The remote chat identifier the adapter speaks (Baileys JID for WhatsApp). */
  remote_jid: string;
  /** Best-effort sender label captured at receive time. */
  push_name: string | null;
  /** Best-effort chat label (group subject or contact name). */
  chat_name: string | null;
  /** Authoritative sender id; for 1:1 fromMe messages, the paired account. */
  sender_jid?: string | null;
  sender_name: string | null;
  /** Plain text body (or media caption). */
  text: string;
  /** Source message timestamp in ISO-8601 format, when provided by the platform. */
  timestamp: string | null;
  /** Media captured by the adapter, forwarded through the agent's attachment path. */
  attachments?: ContentPart[];
  /** Adapter-specific message id (used for de-dup on adapter restart). */
  message_id: string | null;
  /** Informational only — routing is by remote id either way. */
  is_group: boolean;
  /** Legacy group participant JID; new adapters set `sender_jid` instead. */
  participant_jid: string | null;
  /** Sender from the agent's perspective; see `message-role.ts`. */
  role: MessageRole;
  /** Present when the adapter forwards a platform/system update instead of a chat line. */
  event?: InboundEvent;
}

export interface StatusUpdate {
  status: BridgeStatus;
  /** Base64 data URL when status='pairing' (and the adapter has produced a fresh QR). */
  qr_data_url?: string | null;
  /** Human-readable error when status='error'. */
  error?: string | null;
  /** Remote-account identifier once paired (e.g. WhatsApp phone JID). */
  paired_id?: string | null;
}

export type InboundHandler = (msg: InboundMessage) => void | Promise<void>;
export type StatusHandler = (update: StatusUpdate) => void;

/** One chat known to the adapter; powers the UI chat picker. */
export interface ChatInfo {
  remote_jid: string;
  name: string | null;
  is_group: boolean;
  /** Unix ms of last observed activity (for ordering). null = never seen a message. */
  last_message_at: number | null;
}

export interface BridgeAdapter {
  readonly bridge_id: string;
  /** Idempotent — calling twice is a no-op. */
  start(): Promise<void>;
  /** Idempotent — releases the connection without wiping stored auth. */
  stop(): Promise<void>;
  /** Send a plain-text reply on this channel. Throws on transport error. */
  sendText(remote_jid: string, text: string): Promise<void>;
  /** Best-effort typing indicator; may no-op. The caller swallows errors. */
  sendTyping(remote_jid: string, typing: boolean): Promise<void>;
  /** Register handlers. Must be called BEFORE start(). */
  onInboundMessage(handler: InboundHandler): void;
  onStatusChange(handler: StatusHandler): void;
  /** Chats observed since connecting; [] when not connected. */
  listChats?(): ChatInfo[];
  /** Refresh the chat list on demand (e.g. group metadata). */
  refreshChats?(): Promise<void>;
  /** Resolve freeform input (typically a phone number) to a chat, or null. */
  lookupChat?(input: string): Promise<ChatInfo | null>;
  /** Public https link that opens this chat in the platform's app, or null. */
  chatLink?(remote_jid: string): string | null;
}

/**
 * Extension for HTTP-delivered push channels: called from the HTTP receiver,
 * it reports accepted/duplicate/routed without awaiting the agent run.
 */
export interface InboundWebhookAdapter extends BridgeAdapter {
  deliverWebhookEvent(event: WebhookEvent): Promise<WebhookDeliveryResult>;
}

export interface BridgeModule extends BridgeModuleInfo {
  createAdapter(bridgeId: string): BridgeAdapter;
  removeAuth(bridgeId: string): void | Promise<void>;
}
