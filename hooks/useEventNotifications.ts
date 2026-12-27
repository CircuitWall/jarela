"use client";
import { useCallback, useEffect, useRef, useState } from "react";
import { unified } from "@/hooks/hookUtils";
import { pushToast } from "@/lib/ui/toasts";
import { readBrowserValue, writeBrowserValue } from "@/lib/ui/browser-store";
import { SERVER_ACTIVITY_UPDATE_EVENT } from "@/api/health";
import { api } from "@/api/client";
import {
  isQuietHours,
  NOTIFICATION_SETTINGS_CHANGED_EVENT,
  type NotificationSettings,
  type QuietHoursSettings,
} from "@/api/notification-settings";
import { formatNotificationEvent, isNotifiableEvent } from "@/api/notification-format";
import { errorFingerprint, toErrorPresentation } from "@/api/error-presentation";
import { showSystemNotification } from "@/hooks/useSystemNotify";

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
  error?: string;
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
  // Universal quiet hours (ADR-0155) gate OS notifications only; in-app toasts,
  // unread badges, and thread refreshes stay live. Null means "not quiet"
  // (fail open before the settings resolve or when the request fails).
  const quietHoursRef = useRef<QuietHoursSettings | null>(null);
  const [connected, setConnected] = useState(false);
  const [lastEventTs, setLastEventTs] = useState<number>(lastTsRef.current);
  const [lastError, setLastError] = useState<string | null>(null);
  const [reconnectNonce, setReconnectNonce] = useState(0);
  const reconnectNow = useCallback(() => {
    setReconnectNonce((n) => n + 1);
  }, []);

  useEffect(() => {
    let cancelled = false;
    void api.notifications.settings()
      .then((settings) => {
        if (!cancelled) quietHoursRef.current = settings.quiet_hours;
      })
      .catch(() => { /* fail open: treat as not quiet */ });
    if (typeof window === "undefined") return () => { cancelled = true; };
    // The Settings panel dispatches this after a successful save so the gate
    // updates without a reload.
    const onChanged = (event: Event) => {
      const detail = (event as CustomEvent<NotificationSettings | undefined>).detail;
      if (detail && typeof detail === "object" && detail.quiet_hours) {
        quietHoursRef.current = detail.quiet_hours;
      }
    };
    window.addEventListener(NOTIFICATION_SETTINGS_CHANGED_EVENT, onChanged);
    return () => {
      cancelled = true;
      window.removeEventListener(NOTIFICATION_SETTINGS_CHANGED_EVENT, onChanged);
    };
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
        routeStreamMessage(msg.data, lastTsRef, setLastEventTs, optsRef.current, quietHoursRef);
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

  // The service worker posts focus requests when a notification is clicked and
  // an existing window is focused; relay them to the same in-page event.
  useEffect(() => {
    if (typeof window === "undefined" || typeof navigator === "undefined") return;
    const serviceWorker = (navigator as Navigator & { serviceWorker?: ServiceWorkerContainer }).serviceWorker;
    if (!serviceWorker || typeof serviceWorker.addEventListener !== "function") return;
    const onMessage = (event: MessageEvent) => {
      const data = event.data as { type?: unknown; agentId?: unknown; threadId?: unknown } | null | undefined;
      if (!data || data.type !== "jarela:focus-agent") return;
      const agentId = typeof data.agentId === "string" && data.agentId ? data.agentId : null;
      const threadId = typeof data.threadId === "string" && data.threadId ? data.threadId : null;
      window.dispatchEvent(new CustomEvent("jarela:focus-agent", {
        detail: { agentId, threadId },
      }));
    };
    serviceWorker.addEventListener("message", onMessage);
    return () => {
      if (typeof serviceWorker.removeEventListener === "function") {
        serviceWorker.removeEventListener("message", onMessage);
      }
    };
  }, []);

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
  quietHoursRef: { current: QuietHoursSettings | null },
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
  if (!isNotifiableEvent(ev)) return;
  handleEvent(ev, options, quietHoursRef);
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

const RUN_FAILED_SUMMARY =
  "The run failed before producing a response. Open the chat for details, or check the server logs.";

type ErrorEnhancement = {
  body: string;
  details?: string;
  code?: string;
  dedupeKey: string;
};

function errorEnhancement(ev: NotifEvent, title: string): ErrorEnhancement | null {
  if (ev.type === "run_completed" && ev.status === "error") {
    const presentation = toErrorPresentation({
      error: ev.error,
      fallbackTitle: title,
      title,
      summary: RUN_FAILED_SUMMARY,
      context: { panel: "notifications", action: "background_run", thread_id: ev.thread_id },
    });
    return {
      body: presentation.summary,
      dedupeKey: errorFingerprint(presentation),
      ...(ev.error ? { details: presentation.details, code: presentation.code } : {}),
    };
  }
  if (ev.type === "task_completed" && ev.status === "error") {
    const presentation = toErrorPresentation({
      error: ev.error,
      fallbackTitle: title,
      title,
      context: { panel: "notifications", action: "background_task", task_id: ev.task_id },
    });
    return {
      body: presentation.summary,
      details: presentation.details,
      code: presentation.code,
      dedupeKey: errorFingerprint(presentation),
    };
  }
  return null;
}

function handleEvent(
  ev: NotifEvent,
  options: Options,
  quietHoursRef: { current: QuietHoursSettings | null },
) {
  if (!options.shouldNotify(ev)) return;
  const formatted = formatNotificationEvent(ev, options.resolveAgentName);
  if (!formatted) return;
  const enhanced = errorEnhancement(ev, formatted.title);
  const body = enhanced?.body ?? formatted.body;

  // The in-app toast drives the per-agent unread badge; the OS notification is layered on top.
  pushToast({
    kind: formatted.kind,
    source: formatted.source,
    sourceLabel: formatted.sourceLabel,
    title: formatted.title,
    body,
    preview: ev.preview || undefined,
    agent_id: formatted.agentId,
    thread_id: formatted.threadId,
    ttl: 6000,
    ...(enhanced ? {
      ...(enhanced.details !== undefined ? { details: enhanced.details } : {}),
      dedupeKey: enhanced.dedupeKey,
      ...(enhanced.code !== undefined ? { code: enhanced.code } : {}),
    } : {}),
  });

  // Universal quiet hours suppress the OS notification only; the toast above
  // already drives the unread badge.
  const quietHours = quietHoursRef.current;
  if (quietHours && isQuietHours(quietHours, new Date())) return;

  if (typeof Notification === "undefined" || Notification.permission !== "granted") return;
  const icon = options.resolveAgentIcon?.(formatted.agentId) || "/icon-192.png";
  void showSystemNotification({
    title: formatted.title,
    body,
    tag: formatted.tag,
    icon,
    data: {
      agentId: formatted.agentId,
      threadId: formatted.threadId,
      url: formatted.url,
    },
  });
}
