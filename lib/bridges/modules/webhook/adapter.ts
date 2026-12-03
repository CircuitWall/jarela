import { resolveRoute } from "@/lib/bridges/router";
import { createContentCache } from "@/lib/cache/keyed-cache";
import { errorMessage } from "@/lib/utils/error";
import { InProcessBridgeAdapter, setBounded } from "../../adapter-base";
import type {
  ChatInfo,
  InboundWebhookAdapter,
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
 * Bidirectional adapter for external systems that push JSON events over HTTP
 * (ADR-0142). Deliveries are deduped and routed like every other bridge; a
 * routed delivery may carry a reply target that is held in memory per remote
 * id (never persisted or prompted) and receives the agent's reply. Unrouted
 * events are accepted but never reach the dispatcher.
 */
export class WebhookBridgeAdapter extends InProcessBridgeAdapter implements InboundWebhookAdapter {
  private readonly recentIds = createContentCache<boolean>(RECENT_LIMIT);
  /** Event type → unix ms it was last observed (drives `listChats`). */
  private readonly observedTypes = new Map<string, number>();
  /** Event type (remote id) → in-memory reply target from the latest routed delivery. */
  private readonly replyTargets = new Map<string, WebhookReplyTarget>();

  // Forget per-process transport state so a stale device cannot receive a reply after stop.
  protected onStop(): void {
    this.replyTargets.clear();
  }

  /**
   * POST the agent's reply to the stored callback target. Throws when it is
   * unreachable or answers non-2xx (redirects are never followed).
   */
  async sendText(remote_jid: string, text: string): Promise<void> {
    const target = this.replyTargets.get(remote_jid);
    if (!target) {
      console.log(`[bridge ${this.bridge_id}] no reply target for ${remote_jid}`);
      return;
    }

    const response = await this.postToReplyTarget(
      target,
      { type: "reply", bridge_id: this.bridge_id, remote_jid, text },
      REPLY_TIMEOUT_MS,
    ).catch((err: unknown) => {
      throw new Error(`webhook reply failed for ${remote_jid}: ${errorMessage(err)}`, { cause: err });
    });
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

  /** Dedupe, route, and hand one validated event to the dispatcher without awaiting the run. */
  async deliverWebhookEvent(event: WebhookEvent): Promise<WebhookDeliveryResult> {
    if (!this.running || !this.inboundHandler) {
      return { accepted: false, duplicate: false, routed: false };
    }

    const deliveryId = event.id && event.id.length > 0 ? event.id : null;
    if (deliveryId !== null && this.recentIds.has(deliveryId)) {
      return { accepted: true, duplicate: true, routed: false };
    }
    if (deliveryId !== null) this.recentIds.set(deliveryId, true);
    setBounded(this.observedTypes, event.type, Date.now(), CHAT_LIMIT);

    const route = resolveRoute(this.bridge_id, event.type);
    if (!route) {
      return { accepted: true, duplicate: false, routed: false };
    }

    // A routed delivery without a target clears the stored one so a stale target cannot get a later reply.
    if (event.reply) {
      setBounded(this.replyTargets, event.type, {
        url: event.reply.url,
        token: event.reply.token ?? null,
        deviceName: event.reply.deviceName ?? null,
      }, REPLY_TARGET_LIMIT);
    } else {
      this.replyTargets.delete(event.type);
    }

    const senderName = event.reply?.deviceName ?? SENDER_NAME;
    this.dispatchDetached(this.inboundHandler, {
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
    }, "webhook event dispatch failed");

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

  private async postToReplyTarget(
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
