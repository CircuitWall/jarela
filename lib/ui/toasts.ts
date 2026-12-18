"use client";
import { useEffect, useState } from "react";
import type { ErrorReportInput } from "./error-report";

export type NotifSource = "run" | "task" | "bridge" | "system";

export interface Toast {
  id: string;
  kind: "info" | "success" | "error";
  source: NotifSource;
  sourceLabel: string;
  title: string;
  body: string;
  preview?: string;
  agent_id: string | null;
  thread_id: string | null;
  href?: string;
  hrefLabel?: string;
  created_at: number;
  ttl: number;
  details?: string;
  reportInput?: ErrorReportInput;
  dedupeKey?: string;
  occurrences?: number;
  code?: string;
  requestId?: string;
}

let toasts: Toast[] = [];
const listeners = new Set<(t: Toast[]) => void>();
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

const unreadByAgent = new Map<string | null, number>();
const unreadListeners = new Set<() => void>();

function notify() {
  for (const l of listeners) l(toasts);
}
function notifyUnread() {
  for (const l of unreadListeners) l();
}

export function pushToast(input: Omit<Toast, "id" | "created_at">): string {
  if (input.dedupeKey) {
    const existing = toasts.find((t) => t.dedupeKey === input.dedupeKey);
    if (existing) {
      const updated: Toast = {
        ...existing,
        ...input,
        id: existing.id,
        created_at: Date.now(),
        occurrences: input.kind === "error" ? (existing.occurrences ?? 1) + 1 : 1,
      };
      toasts = toasts.map((t) => (t.id === existing.id ? updated : t));
      scheduleDismiss(existing.id, updated.ttl);
      notify();
      return existing.id;
    }
  }
  const id = `t-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
  const t: Toast = { ...input, id, created_at: Date.now(), occurrences: input.occurrences ?? 1 };
  toasts = [...toasts, t];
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

