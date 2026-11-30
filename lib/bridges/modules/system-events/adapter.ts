import { resolveRoute } from "@/lib/bridges/router";
import { subscribe, type AppEvent } from "@/lib/notifications/bus";
import { errorMessage } from "@/lib/utils/error";
import type {
  BridgeAdapter,
  ChatInfo,
  InboundHandler,
  StatusHandler,
} from "../../types";
import {
  mapSystemEvent,
  SYSTEM_EVENT_LABELS,
  SYSTEM_EVENT_TYPES,
  type MappedSystemEvent,
} from "./events";

/** Bound the dedupe set so a long-running bridge cannot grow it without limit. */
const RECENT_LIMIT = 100;

/**
 * Inbound-only adapter over Jarela's in-process notification bus.
 *
 * The route table is the filter: every supported event maps to a stable
 * event-type slug, and the adapter forwards a mapped event only when
 * `resolveRoute(bridge_id, eventType)` returns a route. A per-event-type
 * route therefore subscribes to that event; `*` subscribes to all
 * supported events; no route means the event is dropped before any agent
 * thread, activity row, or tool call exists.
 */
export class SystemEventsBridgeAdapter implements BridgeAdapter {
  readonly bridge_id: string;

  private inboundHandler: InboundHandler | null = null;
  private statusHandler: StatusHandler | null = null;
  private unsubscribe: (() => void) | null = null;
  private running = false;
  private readonly recentIds = new Set<string>();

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
    this.unsubscribe = subscribe((event) => this.handleEvent(event));
    this.statusHandler?.({ status: "connected" });
  }

  async stop(): Promise<void> {
    if (!this.running) return;
    this.running = false;
    this.unsubscribe?.();
    this.unsubscribe = null;
    this.statusHandler?.({ status: "disconnected" });
  }

  sendText(_remote_jid: string, _text: string): Promise<void> {
    // This bridge is inbound-only: the agent's run is the delivery. Nothing
    // is sent back to the notification bus, which also prevents echo loops.
    return Promise.resolve();
  }

  sendTyping(_remote_jid: string, _typing: boolean): Promise<void> {
    return Promise.resolve();
  }

  listChats(): ChatInfo[] {
    return SYSTEM_EVENT_TYPES.map((eventType) => ({
      remote_jid: eventType,
      name: SYSTEM_EVENT_LABELS[eventType],
      is_group: false,
      last_message_at: null,
    }));
  }

  private handleEvent(event: AppEvent): void {
    try {
      if (!this.running || !this.inboundHandler) return;

      const mapped = mapSystemEvent(event);
      if (!mapped) return;

      // The route is the subscription/filter. Unrouted event types never
      // reach the dispatcher, so they cannot create threads or agent runs.
      const route = resolveRoute(this.bridge_id, mapped.event_type);
      if (!route) return;
      if (this.isSelfEvent(mapped, route.agent_id)) return;
      if (this.recentIds.has(mapped.message_id)) return;

      this.remember(mapped.message_id);
      void Promise.resolve(this.inboundHandler({
        remote_jid: mapped.event_type,
        push_name: "Jarela system",
        chat_name: mapped.label,
        sender_jid: "jarela",
        sender_name: "Jarela system",
        text: mapped.text,
        timestamp: new Date(mapped.ts).toISOString(),
        message_id: mapped.message_id,
        is_group: false,
        participant_jid: null,
        role: "system",
      })).catch((err) => {
        console.error(
          `[bridge ${this.bridge_id}] system event dispatch failed:`,
          errorMessage(err),
        );
      });
    } catch (err) {
      // Adapter callbacks must never throw into the bus dispatch loop.
      console.error(
        `[bridge ${this.bridge_id}] system event handling failed:`,
        errorMessage(err),
      );
    }
  }

  /**
   * Suppress events caused by this bridge's own agent turn. Without this,
   * routing `run_completed` or `bridge_message_received` back to the same
   * agent would make each event trigger another run indefinitely. Events
   * from this bridge are always dropped (the bridge is inbound-only and
   * has no chat of its own); run completions from the route's own agent
   * are dropped as well.
   */
  private isSelfEvent(event: MappedSystemEvent, routeAgentId: string): boolean {
    if (event.source_bridge_id === this.bridge_id) return true;
    if (event.event_type === "run_completed" || event.event_type === "run_failed") {
      return event.source_agent_id === routeAgentId;
    }
    return false;
  }

  private remember(messageId: string): void {
    this.recentIds.add(messageId);
    if (this.recentIds.size <= RECENT_LIMIT) return;
    const oldest = this.recentIds.values().next().value;
    if (oldest !== undefined) this.recentIds.delete(oldest);
  }
}
