"use client";

// Cross-view log focus store: an error toast can request that Settings > Logs
// open with a filter applied, whether the Logs panel is already mounted or
// mounts later after navigation.

export const MAX_LOG_FOCUS_QUERY_LENGTH = 200;

type LogFocusListener = (query: string) => void;

let pendingQuery: string | null = null;
const listeners = new Set<LogFocusListener>();

function normalizeQuery(query: string): string | null {
  if (typeof query !== "string") return null;
  const trimmed = query.trim();
  if (!trimmed) return null;
  return trimmed.slice(0, MAX_LOG_FOCUS_QUERY_LENGTH);
}

export function focusLogs(query: string): void {
  const normalized = normalizeQuery(query);
  if (normalized === null) return;
  const snapshot = Array.from(listeners);
  if (snapshot.length === 0) {
    pendingQuery = normalized;
    return;
  }
  // A mounted panel receives the update directly; do not leave a stale pending
  // filter that would reapply on a later remount.
  pendingQuery = null;
  for (const listener of snapshot) {
    try {
      listener(normalized);
    } catch {
      // Isolate subscriber failures so one broken panel does not block the rest.
    }
  }
}

export function consumePendingLogFocus(): string | null {
  const query = pendingQuery;
  pendingQuery = null;
  return query;
}

export function subscribeLogFocus(listener: LogFocusListener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function _resetLogFocusForTest(): void {
  pendingQuery = null;
  listeners.clear();
}
