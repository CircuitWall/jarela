"use client";
// In-app toast pub/sub (module-level state + React hooks, like the loading
// store). Toasts come from the /events SSE feed. Unread counts are tracked
// per agent so the header and per-agent surfaces share one source of truth.
import { useEffect, useState } from "react";
// Type-only import — no runtime cycle with error-report.ts.
import type { ErrorReportInput } from "./error-report";

// What triggered the notification (task ping vs agent reply vs bridge message).
export type NotifSource = "run" | "task" | "bridge" | "system";

export interface Toast {
  id: string;
  kind: "info" | "success" | "error";
  source: NotifSource;
  // Human label for the source, e.g. "Scheduled task", "WhatsApp", "Reply".
  sourceLabel: string;
  title: string;
  body: string;
  preview?: string;
  agent_id: string | null;
  thread_id: string | null;
  // In-app deep link rendered as an action button (parsed by lib/ui/navigate).
  href?: string;
  hrefLabel?: string;
  created_at: number;
  // Auto-dismiss timeout in ms (0 = sticky)
  ttl: number;
  // Error-toast details and "Report this issue" payload, set by pushErrorToast.
  details?: string;
  reportInput?: ErrorReportInput;
  // A push whose dedupeKey is already on-screen updates that toast in place
  // (same id, refreshed created_at and ttl) instead of stacking another card.
  dedupeKey?: string;
}

let toasts: Toast[] = [];
const listeners = new Set<(t: Toast[]) => void>();
// Auto-dismiss handles by toast id, so a dedupe refresh can reschedule instead
// of dismissing the refreshed toast at the original deadline.
const dismissTimers = new Map<string, ReturnType<typeof setTimeout>>();

function scheduleDismiss(id: string, ttl: number): void {
  clearTimeout(dismissTimers.get(id));
  dismissTimers.delete(id);
  if (ttl > 0) {
    const handle = setTimeout(() => {
      dismissTimers.delete(id);
      dismissToast(id);
    }, ttl);
    dismissTimers.set(id, handle);
  }
}

// Per-agent unread counts. The `null` bucket holds events with no agent
// (system messages). Total = sum of all buckets.
const unreadByAgent = new Map<string | null, number>();
const unreadListeners = new Set<() => void>();

function notify() {
  for (const l of listeners) l(toasts);
}
function notifyUnread() {
  for (const l of unreadListeners) l();
}

export function pushToast(input: Omit<Toast, "id" | "created_at">): string {
  // Dedupe: keep the id (so the ToastCard stays mounted with its expanded
  // state), restart the countdown, and do not bump the unread badge.
  if (input.dedupeKey) {
    const existing = toasts.find((t) => t.dedupeKey === input.dedupeKey);
    if (existing) {
      const updated: Toast = { ...existing, ...input, id: existing.id, created_at: Date.now() };
      toasts = toasts.map((t) => (t.id === existing.id ? updated : t));
      scheduleDismiss(existing.id, updated.ttl);
      notify();
      return existing.id;
    }
  }
  const id = `t-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
  const t: Toast = { ...input, id, created_at: Date.now() };
  toasts = [...toasts, t];
  // Empty agent_id strings count as system (null) so the same clear path applies.
  const key = t.agent_id && t.agent_id.trim().length > 0 ? t.agent_id : null;
  unreadByAgent.set(key, (unreadByAgent.get(key) ?? 0) + 1);
  notify();
  notifyUnread();
  scheduleDismiss(id, t.ttl);
  return id;
}

export function dismissToast(id: string): void {
  clearTimeout(dismissTimers.get(id));
  dismissTimers.delete(id);
  const before = toasts.length;
  toasts = toasts.filter((t) => t.id !== id);
  if (toasts.length !== before) notify();
}

export function clearUnreadForAgent(agentId: string | null): void {
  if (!unreadByAgent.has(agentId)) return;
  unreadByAgent.delete(agentId);
  notifyUnread();
}

function snapshotByAgent(): Map<string | null, number> {
  return new Map(unreadByAgent);
}

function totalUnread(): number {
  let n = 0;
  for (const v of unreadByAgent.values()) n += v;
  return n;
}

export function useToasts(): Toast[] {
  const [s, setS] = useState<Toast[]>(toasts);
  useEffect(() => {
    const fn = (t: Toast[]) => setS(t);
    listeners.add(fn);
    setS(toasts);
    return () => { listeners.delete(fn); };
  }, []);
  return s;
}

export function useUnreadCount(): number {
  const [n, setN] = useState<number>(() => totalUnread());
  useEffect(() => {
    const fn = () => setN(totalUnread());
    unreadListeners.add(fn);
    fn();
    return () => { unreadListeners.delete(fn); };
  }, []);
  return n;
}

// Snapshot of per-agent unread counts; re-renders on every push/clear (tiny map).
export function useUnreadByAgent(): Map<string | null, number> {
  const [m, setM] = useState<Map<string | null, number>>(() => snapshotByAgent());
  useEffect(() => {
    const fn = () => setM(snapshotByAgent());
    unreadListeners.add(fn);
    fn();
    return () => { unreadListeners.delete(fn); };
  }, []);
  return m;
}

