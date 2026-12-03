import { resolveRoute } from "@/lib/bridges/router";
import { subscribe, type AppEvent } from "@/lib/notifications/bus";
import { createContentCache } from "@/lib/cache/keyed-cache";
import { errorMessage } from "@/lib/utils/error";
import { InProcessBridgeAdapter } from "../../adapter-base";
import type { ChatInfo } from "../../types";
import {
  mapSystemEvent,
  SYSTEM_EVENT_LABELS,
  SYSTEM_EVENT_TYPES,
  type MappedSystemEvent,
} from "./events";

/** Bound the dedupe set so a long-running bridge cannot grow it without limit. */
const RECENT_LIMIT = 100;

/**
 * Inbound-only adapter over Jarela's in-process notification bus. The route
 * table is the subscription: a mapped event is forwarded only when
 * `resolveRoute(bridge_id, eventType)` returns a route.
 */
export class SystemEventsBridgeAdapter extends InProcessBridgeAdapter {
  private unsubscribe: (() => void) | null = null;
  private readonly recentIds = createContentCache<boolean>(RECENT_LIMIT);

  protected onStart(): void {
    this.unsubscribe = subscribe((event) => this.handleEvent(event));
  }

  protected onStop(): void {
    this.unsubscribe?.();
    this.unsubscribe = null;
  }

  // Inbound-only: nothing is sent back to the bus, which also prevents echo loops.
  sendText(_remote_jid: string, _text: string): Promise<void> {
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

      const route = resolveRoute(this.bridge_id, mapped.event_type);
      if (!route) return;
      if (this.isSelfEvent(mapped, route.agent_id)) return;
      if (this.recentIds.has(mapped.message_id)) return;

      this.recentIds.set(mapped.message_id, true);
      this.dispatchDetached(this.inboundHandler, {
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
      }, "system event dispatch failed");
    } catch (err) {
      // Adapter callbacks must never throw into the bus dispatch loop.
      console.error(
        `[bridge ${this.bridge_id}] system event handling failed:`,
        errorMessage(err),
      );
    }
  }

  /** Drop this bridge's own events and the route agent's run completions (no self-loops). */
  private isSelfEvent(event: MappedSystemEvent, routeAgentId: string): boolean {
    if (event.source_bridge_id === this.bridge_id) return true;
    if (event.event_type === "run_completed" || event.event_type === "run_failed") {
      return event.source_agent_id === routeAgentId;
    }
    return false;
  }
}
