"use client";
// Bidirectional sync between AppContext (tab + selectedItem) and the URL, mounted once in
// AppShell. Uses history.replaceState rather than router.replace(), whose soft navigation
// can re-mount route segments and disturb the <Activity> tab keepalive.

import { useCallback, useEffect, useRef } from "react";
import { useAppContext, type Tab } from "@/contexts/AppContext";
import { unified } from "@/hooks/hookUtils";
import { buildHref, parseHref } from "@/lib/ui/navigate";

const TABS: Tab[] = ["chat", "dashboard", "agents", "memory", "documents", "models", "credentials", "mcp", "extensions", "tools", "tasks", "bridges", "profile", "harness", "settings"];

export function useUrlSync() {
  const { state, dispatch } = useAppContext();
  // Idempotency guard: skip rewriting a URL this hook just wrote.
  const lastWrittenRef = useRef<string | null>(null);

  const syncFromUrl = useCallback(() => {
    if (typeof window === "undefined") return;
    const href = `${window.location.search}${window.location.hash}`;
    const parsed = parseHref(href);
    let tab = parsed.tab ?? "chat";
    let item = parsed.item ?? null;
    // Legacy: ?tab=extensions now lives at Tools → Packages.
    if (tab === "extensions") {
      tab = "tools";
      item = "packages";
    }
    // One-shot ?agent=<id>[&thread=<id>] hint from the browser extension; the URL rewrite
    // triggered by these dispatches drops it.
    if (parsed.thread && parsed.agent) {
      dispatch({ type: "SELECT_THREAD", threadId: parsed.thread, agentId: parsed.agent });
    } else if (parsed.agent) {
      dispatch({ type: "SET_AGENT", agentId: parsed.agent });
      dispatch({ type: "SET_TAB", tab: "chat" });
    }
    if (TABS.includes(tab)) {
      dispatch({ type: "SET_TAB", tab });
      dispatch({ type: "SET_SELECTION", tab, itemId: item });
    }
  }, [dispatch]);

  const syncToUrl = useCallback(() => {
    if (typeof window === "undefined") return;
    const item = state.selectedItem[state.activeTab] ?? null;
    const hash = window.location.hash.replace(/^#/, "") || null;
    const next = buildHref(state.activeTab, item, hash);
    const current = `${window.location.pathname}${window.location.search}${window.location.hash}`;
    if (current === next || lastWrittenRef.current === next) return;
    lastWrittenRef.current = next;
    window.history.replaceState(null, "", next);
  }, [state.activeTab, state.selectedItem]);

  // Initial read + popstate (back/forward) listener.
  useEffect(() => {
    syncFromUrl();
    window.addEventListener("popstate", syncFromUrl);
    return () => window.removeEventListener("popstate", syncFromUrl);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Mirror reducer → URL, preserving any #fragment so message anchors survive tab toggles.
  useEffect(() => {
    syncToUrl();
  }, [syncToUrl]);

  return unified({ lastWrittenHref: lastWrittenRef.current }, { syncFromUrl, syncToUrl });
}
