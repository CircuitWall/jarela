"use client";
// Scrolls the row matching state.selectedItem[tab] into view with a one-shot highlight.
// The lookup is scoped to the panel's container so ids from different panels can't collide.

import { useEffect, useRef, type RefObject } from "react";
import { useAppContext, type Tab } from "@/contexts/AppContext";

const HIGHLIGHT_CLASS = "jarela-deep-link-flash";
const HIGHLIGHT_MS = 1600;

export function useDeepLinkScroll(tab: Tab, _idPrefix: string, containerRef: RefObject<HTMLElement | null>) {
  const { state } = useAppContext();
  const item = state.selectedItem[tab];
  const lastSeenRef = useRef<string | null>(null);

  useEffect(() => {
    if (!item) {
      lastSeenRef.current = null;
      return;
    }
    if (lastSeenRef.current === item) return;
    const root = containerRef.current ?? document;
    // Defer one frame so freshly-rendered rows exist in the DOM.
    const raf = requestAnimationFrame(() => {
      const safe = item.replace(/"/g, '\\"');
      const el = root.querySelector(`[data-deep-link-id="${safe}"]`) as HTMLElement | null;
      if (!el) return;
      lastSeenRef.current = item;
      const reducedMotion = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false;
      el.scrollIntoView({ behavior: reducedMotion ? "auto" : "smooth", block: "center" });
      el.classList.add(HIGHLIGHT_CLASS);
      setTimeout(() => el.classList.remove(HIGHLIGHT_CLASS), HIGHLIGHT_MS);
    });
    return () => cancelAnimationFrame(raf);
    // idPrefix is stable; we don't depend on it for re-runs.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [item, tab]);
}
