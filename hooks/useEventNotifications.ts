"use client";
import { useCallback, useEffect, useRef, useState } from "react";
import { unified } from "@/hooks/hookUtils";
import { pushToast, type NotifSource } from "@/lib/ui/toasts";
import { readBrowserValue, writeBrowserValue } from "@/lib/ui/browser-store";
import { SERVER_ACTIVITY_UPDATE_EVENT } from "@/api/health";

interface ThreadEvent {
  thread_id: string;
  agent_id: string;
  ts: number;
}

interface RunCompleted extends Omit<ThreadEvent, "agent_id"> {
  type: "run_completed";
  agent_id: string | null;
  status: "done" | "error";
  preview: string;
}

interface TaskCompleted extends ThreadEvent {
  type: "task_completed";
  task_id: string;
  prompt: string;
  status: "done" | "error" | "skipped" | "expired" | "cancelled";
  preview: string;
  error?: string;
  silent?: boolean;
  cancel_actor?: "user" | "system";
  cancel_reason?: string;
}

interface BridgeMessageReceived extends ThreadEvent {
  type: "bridge_message_received";
  bridge_id: string;
  remote_jid: string;
  push_name: string | null;
  is_group: boolean;
  preview: string;
}

// Extension/page-capture pushed a user message; refreshes the thread (toast only for page captures).
interface ThreadMessageAdded extends ThreadEvent {
  type: "thread_message_added";
  source: "page_capture" | "extension" | "system_signal";
}

interface AutomationActivity extends ThreadEvent {
  type: "automation_activity";
}

// Background health-probe transition, surfaced as a sticky toast.
interface HealthAlert {
  type: "health_alert";
  probe: string;
  label: string;
  category: "integration" | "llm";
  status: "auth_failed" | "transient" | "error" | "recovered";
  error: string | null;
  ts: number;
}

interface ActivityUpdate {
  type: "activity_update";
  active_runs: number;
}

type NotifEvent = RunCompleted | TaskCompleted | BridgeMessageReceived;
type StreamEvent = NotifEvent | ThreadMessageAdded | AutomationActivity | HealthAlert | ActivityUpdate;

interface Options {
  // False suppresses toast and OS notification (e.g. the user is viewing that agent).
  shouldNotify: (ev: NotifEvent) => boolean;
  resolveAgentName: (agentId: string | null) => string;
  // Avatar URL for OS notifications; falls back to /icon-192.png.
  resolveAgentIcon?: (agentId: string | null) => string | null | undefined;
}

type Formatted = {
  title: string;
  body: string;
  kind: "info" | "success" | "error";
  source: NotifSource;
  sourceLabel: string;
};

const REPLAY_EVENTS = new Set([
  "automation_activity", "thread_message_added", "health_alert",
  "run_completed", "task_completed", "bridge_message_received",
]);

// Persist the replay cursor so a suspended PWA replays events it missed, clamped to the
// bus's 6h recent window.
const LAST_TS_KEY = "jarela.notif.lastTs";
const MAX_REPLAY_WINDOW_MS = 6 * 60 * 60 * 1000;

function loadLastTs(): number {
  const raw = readBrowserValue(LAST_TS_KEY);
  const n = raw ? Number(raw) : 0;
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.max(n, Date.now() - MAX_REPLAY_WINDOW_MS);
}

/**
 * Subscribes to /api/v1/events: every notifiable event pushes an in-app toast, plus a Web
 * Notification when permission is granted.
 */
export function useEventNotifications(options: Options) {
  const lastTsRef = useRef<number>(loadLastTs());
  const optsRef = useRef(options);
  optsRef.current = options;
  const [connected, setConnected] = useState(false);
  const [lastEventTs, setLastEventTs] = useState<number>(lastTsRef.current);
  const [lastError, setLastError] = useState<string | null>(null);
  const [reconnectNonce, setReconnectNonce] = useState(0);
  const reconnectNow = useCallback(() => {
    setReconnectNonce((n) => n + 1);
  }, []);

  useEffect(() => {
    if (typeof window === "undefined" || typeof EventSource === "undefined") return;

    let es: EventSource | null = null;
    let cancelled = false;
    let backoff = 500;
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
    const clearTimer = () => {
      if (reconnectTimer) clearTimeout(reconnectTimer);
      reconnectTimer = null;
    };

    function connect() {
      if (cancelled) return;
      es = new EventSource(`/api/v1/events?since=${lastTsRef.current}`);
      es.onopen = () => {
        setConnected(true);
        setLastError(null);
      };
      es.onmessage = (msg) => {
        backoff = 500;
        routeStreamMessage(msg.data, lastTsRef, setLastEventTs, optsRef.current);
      };
      es.onerror = () => {
        setConnected(false);
        setLastError("event stream disconnected");
        es?.close();
        es = null;
        if (cancelled) return;
        reconnectTimer = setTimeout(connect, Math.min(backoff, 30_000));
        backoff = Math.min(backoff * 2, 30_000);
      };
    }

    connect();
    // iOS can suspend SSE without an error, so replay missed events on foreground.
    const onVisible = () => {
      if (document.visibilityState !== "visible") return;
      clearTimer();
      try { es?.close(); } catch { /* */ }
      es = null;
      backoff = 500;
      connect();
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      cancelled = true;
      setConnected(false);
      clearTimer();
      document.removeEventListener("visibilitychange", onVisible);
      es?.close();
    };
  }, [reconnectNonce]);

  return unified({ connected, lastEventTs, lastError }, { reconnectNow });
}

function emitThreadUpdated(detail: { thread_id: string; agent_id: string | null; replace_existing?: boolean }) {
  window.dispatchEvent(new CustomEvent("jarela:thread-updated", { detail }));
}

function routeStreamMessage(
  data: string,
  lastTsRef: { current: number },
  setLastEventTs: (ts: number) => void,
  options: Options,
) {
  let ev: StreamEvent;
  try { ev = JSON.parse(data) as StreamEvent; } catch { return; }
  if (ev.type === "activity_update") {
    if (Number.isSafeInteger(ev.active_runs) && ev.active_runs >= 0) {
      window.dispatchEvent(new CustomEvent(SERVER_ACTIVITY_UPDATE_EVENT, {
        detail: { active_runs: ev.active_runs },
      }));
    }
    return;
  }
  if (!ev.ts) return;
  setLastEventTs(ev.ts);
  // Unknown events update diagnostics but must not advance the replay cursor or badges.
  if (!REPLAY_EVENTS.has(ev.type)) return;
  lastTsRef.current = Math.max(lastTsRef.current, ev.ts);
  writeBrowserValue(LAST_TS_KEY, String(lastTsRef.current));

  if (ev.type === "automation_activity") {
    emitThreadUpdated({ thread_id: ev.thread_id, agent_id: ev.agent_id, replace_existing: true });
    return;
  }
  if (ev.type === "thread_message_added") {
    emitThreadUpdated({ thread_id: ev.thread_id, agent_id: ev.agent_id });
    // Extension refine/fill turns were triggered by the user; only page captures toast.
    if (ev.source === "page_capture") toastPageCapture(ev, options);
    return;
  }
  if (ev.type === "health_alert") {
    toastHealthAlert(ev);
    return;
  }

  // Refresh other open views of the thread even when shouldNotify() suppresses the ping.
  if (ev.thread_id) {
    emitThreadUpdated({
      thread_id: ev.thread_id,
      agent_id: ev.agent_id ?? null,
      replace_existing: ev.type === "task_completed",
    });
  }
  // No-action checks refresh the activity row only: no toast, badge, or OS notification.
  if (
    ev.type === "task_completed"
    && (ev.status === "skipped" || (ev.silent && ev.status !== "error" && ev.status !== "expired"))
  ) return;
  handleEvent(ev, options);
}

function toastPageCapture(ev: ThreadMessageAdded, options: Options) {
  pushToast({
    kind: "info",
    source: "system",
    sourceLabel: "Page capture",
    title: `📎 Captured to ${options.resolveAgentName(ev.agent_id)}`,
    body: "A page snippet was added to the most recent thread. Open Jarela to follow up.",
    agent_id: ev.agent_id,
    thread_id: ev.thread_id,
    ttl: 5000,
  });
}

// The dedupeKey lets a recovery replace the failing card instead of stacking.
function toastHealthAlert(ev: HealthAlert) {
  const recovered = ev.status === "recovered";
  pushToast({
    kind: recovered ? "success" : "error",
    source: "system",
    sourceLabel: ev.category === "llm" ? "LLM provider" : "Integration",
    title: recovered ? `${ev.label} recovered` : `${ev.label} is failing`,
    body: ev.error ?? (recovered ? "Probe is green again." : "Probe failed."),
    agent_id: null,
    thread_id: null,
    href: "/setup",
    hrefLabel: "Open setup",
    ttl: recovered ? 6000 : 0,
    dedupeKey: `health:${ev.category}:${ev.label}`,
  });
}

function handleEvent(ev: NotifEvent, options: Options) {
  if (!options.shouldNotify(ev)) return;
  const { title, body, kind, source, sourceLabel } = format(ev, options.resolveAgentName);

  // The in-app toast drives the per-agent unread badge; the OS notification is layered on top.
  pushToast({
    kind,
    source,
    sourceLabel,
    title,
    body,
    preview: ev.preview || undefined,
    agent_id: ev.agent_id,
    thread_id: ev.thread_id || null,
    ttl: 6000,
  });

  if (typeof Notification === "undefined" || Notification.permission !== "granted") return;
  try {
    const tag =
      ev.type === "run_completed" ? `run:${ev.thread_id}` :
        ev.type === "task_completed" ? `task:${ev.task_id}` :
          `bridge:${ev.bridge_id}:${ev.remote_jid}`;
    const n = new Notification(title, {
      body: ev.preview ? `${body}\n\n${ev.preview}` : body,
      tag,
      icon: options.resolveAgentIcon?.(ev.agent_id) || "/icon-192.png",
    });
    n.onclick = () => {
      window.focus();
      if (ev.agent_id) {
        window.dispatchEvent(new CustomEvent("jarela:focus-agent", {
          detail: { agentId: ev.agent_id, threadId: ev.thread_id ?? null },
        }));
      }
      n.close();
    };
  } catch { /* OS rejected — the toast is already up */ }
}

function formatTask(ev: TaskCompleted, name: string): Pick<Formatted, "title" | "body" | "kind"> {
  if (ev.status === "expired") {
    return {
      title: `${name} — background task expired`,
      body: "The queued check became stale before it could start.",
      kind: "error",
    };
  }
  if (ev.status === "cancelled" && ev.cancel_actor === "system") {
    return {
      title: `${name} — background task cancelled by the system`,
      body: ev.cancel_reason ? `Stopped automatically: ${ev.cancel_reason}.` : "Stopped automatically before it finished.",
      kind: "info",
    };
  }
  if (ev.status === "cancelled") {
    return { title: `${name} — background task cancelled`, body: "The active check was stopped.", kind: "info" };
  }
  if (ev.status === "error") {
    return { title: `${name} — scheduled task failed`, body: ev.error ?? "Task failed.", kind: "error" };
  }
  return { title: `${name} — scheduled task completed`, body: ev.preview || "(no output)", kind: "success" };
}

function format(ev: NotifEvent, resolveName: (id: string | null) => string): Formatted {
  const name = resolveName(ev.agent_id);
  if (ev.type === "run_completed") {
    const failed = ev.status === "error";
    return {
      title: failed ? `${name} — error` : `${name} replied`,
      body: ev.preview || (failed ? "Run failed." : "Response ready."),
      kind: failed ? "error" : "info",
      source: "run",
      sourceLabel: "Reply",
    };
  }
  if (ev.type === "task_completed") {
    return { ...formatTask(ev, name), source: "task", sourceLabel: "Scheduled task" };
  }
  // Bridge: "<sender> → <agent>"; group senders are tagged so the title reads alone.
  const who = ev.push_name || ev.remote_jid;
  return {
    title: `${ev.is_group ? `${who} (group)` : who} → ${name}`,
    body: ev.preview || "(no reply)",
    kind: "info",
    source: "bridge",
    sourceLabel: ev.is_group ? "WhatsApp group" : "WhatsApp",
  };
}
