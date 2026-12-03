// Tiny in-process pub/sub for app events delivered through a single SSE endpoint.

import { getConfig } from "@/lib/env/config";
import { getOrCreateGlobal } from "@/lib/utils/global-state";

export type NotificationEvent =
  | {
      type: "automation_activity";
      thread_id: string;
      agent_id: string;
      ts: number;
    }
  | {
      type: "run_completed";
      thread_id: string;
      agent_id: string | null;
      status: "done" | "error";
      preview: string;       // first ~100 chars of assistant reply
      ts: number;
    }
  | {
      type: "task_completed";
      task_id: string;
      agent_id: string;
      prompt: string;
      thread_id: string;
      // "skipped": a silent scheduled task ran but the agent surfaced no reply
      // (NO_REPLY or empty), so notification sinks can drop the ping too.
      status: "done" | "error" | "skipped" | "expired" | "cancelled";
      preview: string;
      error?: string;
      silent?: boolean;
      // Set when status === "cancelled" so the UI can say whether the user
      // stopped the run or the system did (restart, shutdown, soft reset).
      cancel_actor?: "user" | "system";
      cancel_reason?: string;
      ts: number;
    }
  | {
      // Bridge replied to an inbound message on a configured route.
      type: "bridge_message_received";
      bridge_id: string;
      remote_jid: string;
      push_name: string | null;
      is_group: boolean;
      thread_id: string;
      agent_id: string;
      preview: string;       // first ~120 chars of assistant reply
      ts: number;
    }
  | {
      // Message from a chat with no route. Advisory "Add route" hint only; the
      // message itself is dropped.
      type: "bridge_unrouted";
      bridge_id: string;
      remote_jid: string;
      push_name: string | null;
      is_group: boolean;
      preview: string;
      ts: number;
    }
  | {
      // Bridge connection lifecycle, so the UI updates status pills live.
      type: "bridge_status";
      bridge_id: string;
      status: "disconnected" | "pairing" | "connected" | "error";
      error: string | null;
      paired_id: string | null;
      ts: number;
    }
  | {
      // A message landed in a thread without an LLM run (page capture,
      // extension turns, system signals) so the open chat view re-fetches.
      type: "thread_message_added";
      thread_id: string;
      agent_id: string;
      source: "page_capture" | "extension" | "system_signal";
      ts: number;
    }
  | {
      // Health probe state transition (or long re-alert), so every alert is
      // worth surfacing. See lib/health/runner.ts.
      type: "health_alert";
      probe: string;            // e.g. "atlassian", "gmail", "anthropic"
      label: string;            // human label, e.g. "Atlassian (Jira + Confluence)"
      category: "integration" | "llm";
      status: "auth_failed" | "transient" | "error" | "recovered";
      error: string | null;     // null when status="recovered"
      ts: number;
    };

export interface ActivityUpdateEvent {
  type: "activity_update";
  active_runs: number;
}

export type AppEvent = NotificationEvent | ActivityUpdateEvent;

type Listener = (ev: AppEvent) => void;
// JARELA_NOTIFICATION_RING_SIZE overrides this. Captured at module init —
// changes require restart.
const RECENT_LIMIT = getConfig().notificationRingSize;

interface BusState {
  listeners: Set<Listener>;
  recent: NotificationEvent[];
}
const busState = getOrCreateGlobal<BusState>("__jarela_notif_bus", () => ({
  listeners: new Set<Listener>(),
  recent: [],
}));
const listeners = busState.listeners;
const recent = busState.recent;

export function publish(ev: NotificationEvent): void {
  // `recentSince` uses a strict timestamp cursor. Multiple events can be
  // published in one millisecond, so make the cursor unique or reconnects
  // would skip later events carrying the same `ts`.
  const lastTs = recent[recent.length - 1]?.ts ?? 0;
  const event = ev.ts > lastTs ? ev : { ...ev, ts: lastTs + 1 } as NotificationEvent;
  recent.push(event);
  if (recent.length > RECENT_LIMIT) recent.shift();
  dispatch(event);
}

// Activity is current state, not notification history. A fresh SSE subscriber
// receives a snapshot, so these changes do not consume the replay ring.
export function publishTransient(ev: ActivityUpdateEvent): void {
  dispatch(ev);
}

function dispatch(ev: AppEvent): void {
  for (const listener of listeners) {
    try { listener(ev); } catch { /* listener errored, ignore */ }
  }
}

export function subscribe(fn: Listener): () => void {
  listeners.add(fn);
  return () => { listeners.delete(fn); };
}

// Replay events newer than `sinceTs` (used when a client reconnects).
export function recentSince(sinceTs: number): NotificationEvent[] {
  return recent.filter((e) => e.ts > sinceTs);
}
