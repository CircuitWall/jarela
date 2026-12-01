import { resolveRoute } from "@/lib/bridges/router";
import { errorMessage } from "@/lib/utils/error";
import type {
  ChatInfo,
  InboundHandler,
  InboundWebhookAdapter,
  StatusHandler,
  WebhookDeliveryResult,
  WebhookEvent,
  WebhookReplyTarget,
} from "../../types";

/** Bound the dedupe ring so a long-running bridge cannot grow it without limit. */
const RECENT_LIMIT = 500;
/** Bound the observed-type directory (chat picker) to recent event types. */
const CHAT_LIMIT = 100;
/** Bound the serialized payload embedded in the agent prompt. */
const DIGEST_LIMIT = 8000;
/** Bound the per-remote reply-target map (one entry per event type/device). */
const REPLY_TARGET_LIMIT = 100;
/** Outbound reply timeout; one attempt, no retry or durable outbox. */
const REPLY_TIMEOUT_MS = 5_000;
/** Typing indicators are best-effort and must not hold a turn open. */
const TYPING_TIMEOUT_MS = 2_000;

const SENDER_JID = "webhook";
const SENDER_NAME = "Webhook";

/**
 * Bidirectional adapter for external systems that push JSON events over HTTP.
 *
 * There is no persistent connection: inbound deliveries are deduped and
 * routed like every other bridge, and the route table is the subscription.
 * A routed delivery may carry a per-delivery reply target (`event.reply`,
 * read from the delivery headers by the HTTP receiver); the adapter holds
 * that target in memory keyed by remote id and `sendText` POSTs the agent's
 * reply back to it. A delivery without a target sends nothing back
 * (telemetry behavior), and targets are never persisted or prompted.
 *
 * Unrouted events are accepted (a route is configuration, not a payload
 * property) but never reach the dispatcher, so they cannot create threads
 * or agent runs.
 */
export class WebhookBridgeAdapter implements InboundWebhookAdapter {
  readonly bridge_id: string;

  private inboundHandler: InboundHandler | null = null;
  private statusHandler: StatusHandler | null = null;
  private running = false;
  private readonly recentIds = new Set<string>();
  /** Event type → unix ms it was last observed (drives `listChats`). */
  private readonly observedTypes = new Map<string, number>();
  /** Event type (remote id) → in-memory reply target from the latest routed delivery. */
  private readonly replyTargets = new Map<string, WebhookReplyTarget>();

  constructor(bridge_id: string) {
    this.bridge_id = bridge_id;
  }

  onInboundMessage(handler: InboundHandler): void {
    this.inboundHandler = handler;
  }

  onStatusChange(handler: StatusHandler): void {
    this.statusHandler = handler;
  }

  async start(): Promise<void> {
    if (this.running) return;
    this.running = true;
    this.statusHandler?.({ status: "connected" });
  }

  async stop(): Promise<void> {
    if (!this.running) return;
    this.running = false;
    // Targets are per-process transport state: forget them so a stale or
    // restarted device cannot receive a reply after the bridge stops.
    this.replyTargets.clear();
    this.statusHandler?.({ status: "disconnected" });
  }

  /**
   * POST the agent's reply to the callback target stored for this remote id.
   * Throws when the target is unreachable or answers non-2xx (including a
   * redirect, which is never followed) so the dispatcher records the failure.
   */
  async sendText(remote_jid: string, text: string): Promise<void> {
    const target = this.replyTargets.get(remote_jid);
    if (!target) {
      console.log(`[bridge ${this.bridge_id}] no reply target for ${remote_jid}`);
      return;
    }

    let response: Response;
    try {
      response = await this.postToReplyTarget(
        target,
        { type: "reply", bridge_id: this.bridge_id, remote_jid, text },
        REPLY_TIMEOUT_MS,
      );
    } catch (err) {
      throw new Error(
        `webhook reply failed for ${remote_jid}: ${errorMessage(err)}`,
        { cause: err },
      );
    }
    await this.drain(response);
    if (!response.ok) {
      throw new Error(`webhook reply failed for ${remote_jid}: HTTP ${response.status}`);
    }
  }

  /** Best-effort typing indicator; every failure is swallowed. */
  async sendTyping(remote_jid: string, typing: boolean): Promise<void> {
    const target = this.replyTargets.get(remote_jid);
    if (!target) return;
    try {
      const response = await this.postToReplyTarget(
        target,
        { type: "typing", bridge_id: this.bridge_id, remote_jid, typing },
        TYPING_TIMEOUT_MS,
      );
      await this.drain(response);
    } catch {
      // Typing is advisory; the dispatcher shows it optimistically.
    }
  }

  /**
   * Accept one validated event from the HTTP receiver, dedupe it, resolve its
   * route, and hand it to the dispatcher fire-and-forget. Never awaits the
   * agent run — the HTTP caller returns as soon as the event is queued.
   */
  async deliverWebhookEvent(event: WebhookEvent): Promise<WebhookDeliveryResult> {
    if (!this.running || !this.inboundHandler) {
      return { accepted: false, duplicate: false, routed: false };
    }

    const deliveryId = event.id && event.id.length > 0 ? event.id : null;
    if (deliveryId !== null && this.recentIds.has(deliveryId)) {
      return { accepted: true, duplicate: true, routed: false };
    }
    if (deliveryId !== null) this.remember(deliveryId);
    this.observe(event.type);

    // The route is the subscription/filter. Unrouted event types are still
    // accepted, but never reach the dispatcher.
    const route = resolveRoute(this.bridge_id, event.type);
    if (!route) {
      return { accepted: true, duplicate: false, routed: false };
    }

    // Only a routed delivery touches transport state: remember the target it
    // carried, or clear the chat's target so a stale one cannot receive a
    // later reply (telemetry deliveries carry no reply target).
    if (event.reply) {
      this.rememberReplyTarget(event.type, event.reply);
    } else {
      this.replyTargets.delete(event.type);
    }

    const senderName = event.reply?.deviceName ?? SENDER_NAME;
    const handler = this.inboundHandler;
    void Promise.resolve(handler({
      remote_jid: event.type,
      push_name: senderName,
      chat_name: event.type,
      sender_jid: SENDER_JID,
      sender_name: senderName,
      text: this.digest(event.type, event.data),
      timestamp: new Date().toISOString(),
      message_id: event.id ?? null,
      is_group: false,
      participant_jid: null,
      role: event.role ?? "system",
    })).catch((err) => {
      console.error(
        `[bridge ${this.bridge_id}] webhook event dispatch failed:`,
        errorMessage(err),
      );
    });

    return { accepted: true, duplicate: false, routed: true };
  }

  /** Observed event types, newest first, for the UI chat picker. */
  listChats(): ChatInfo[] {
    return Array.from(this.observedTypes.entries())
      .map(([type, lastSeen]) => ({
        remote_jid: type,
        name: type,
        is_group: false,
        last_message_at: lastSeen,
      }))
      .sort((a, b) => (b.last_message_at ?? 0) - (a.last_message_at ?? 0))
      .slice(0, CHAT_LIMIT);
  }

  /** Render the event payload as bounded text for the agent prompt. */
  private digest(type: string, data: Record<string, unknown>): string {
    let json: string;
    try {
      json = JSON.stringify(data, null, 2) ?? "{}";
    } catch {
      json = "[unserializable payload]";
    }
    const body = json.length > DIGEST_LIMIT
      ? `${json.slice(0, DIGEST_LIMIT)}\n…[truncated]`
      : json;
    return `Webhook event "${type}":\n\n${body}`;
  }

  private observe(type: string): void {
    // Re-insert so Map iteration order tracks recency; evict the oldest.
    this.observedTypes.delete(type);
    this.observedTypes.set(type, Date.now());
    if (this.observedTypes.size <= CHAT_LIMIT) return;
    const oldest = this.observedTypes.keys().next().value;
    if (oldest !== undefined) this.observedTypes.delete(oldest);
  }

  private remember(deliveryId: string): void {
    this.recentIds.add(deliveryId);
    if (this.recentIds.size <= RECENT_LIMIT) return;
    const oldest = this.recentIds.values().next().value;
    if (oldest !== undefined) this.recentIds.delete(oldest);
  }

  private rememberReplyTarget(remoteJid: string, target: WebhookReplyTarget): void {
    // Re-insert so Map iteration order tracks recency; evict the oldest.
    this.replyTargets.delete(remoteJid);
    this.replyTargets.set(remoteJid, {
      url: target.url,
      token: target.token ?? null,
      deviceName: target.deviceName ?? null,
    });
    if (this.replyTargets.size <= REPLY_TARGET_LIMIT) return;
    const oldest = this.replyTargets.keys().next().value;
    if (oldest !== undefined) this.replyTargets.delete(oldest);
  }

  private postToReplyTarget(
    target: WebhookReplyTarget,
    payload: Record<string, unknown>,
    timeoutMs: number,
  ): Promise<Response> {
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (target.token) headers.authorization = `Bearer ${target.token}`;
    return fetch(target.url, {
      method: "POST",
      headers,
      body: JSON.stringify(payload),
      redirect: "manual",
      signal: AbortSignal.timeout(timeoutMs),
    });
  }

  /** Release the response stream so the connection can be reused. */
  private async drain(response: Response): Promise<void> {
    if (!response.body) return;
    await response.body.cancel().catch(() => { /* already consumed or closed */ });
  }
}
