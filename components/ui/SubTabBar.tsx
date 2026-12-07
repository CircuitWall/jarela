"use client";

import { Fragment, useCallback, useEffect, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { ChevronLeft, ChevronRight } from "lucide-react";

// Shared horizontal sub-tab strip. iOS-Safari-PWA contracts: tabs stay `shrink-0` so the strip
// overflows, and the container keeps `touch-pan-x` so horizontal swipes scroll it.
// The scrollbar is hidden; mouse users get wheel-to-horizontal mapping and edge arrows.

export interface SubTabItem<T extends string> {
  id: T;
  label: ReactNode;
  icon?: ReactNode;
  badge?: ReactNode;
  /** Optional decorative label rendered immediately before this tab. */
  groupStart?: string;
}

export interface SubTabBarProps<T extends string> {
  tabs: ReadonlyArray<SubTabItem<T>>;
  active: T;
  onChange: (id: T) => void;
  ariaLabel: string;
}

export function SubTabBar<T extends string>({ tabs, active, onChange, ariaLabel }: SubTabBarProps<T>) {
  const scrollerRef = useRef<HTMLDivElement>(null);
  const [canLeft, setCanLeft] = useState(false);
  const [canRight, setCanRight] = useState(false);

  const measure = useCallback(() => {
    const el = scrollerRef.current;
    if (!el) return;
    setCanLeft(el.scrollLeft > 1);
    setCanRight(el.scrollLeft + el.clientWidth < el.scrollWidth - 1);
  }, []);

  useEffect(() => {
    const el = scrollerRef.current;
    if (!el) return;
    measure();
    el.addEventListener("scroll", measure, { passive: true });
    const ro = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(measure);
    ro?.observe(el);
    // Vertical wheel ticks scroll the strip sideways until it hits an end; deltaX gestures are left alone.
    const onWheel = (e: WheelEvent) => {
      if (Math.abs(e.deltaX) >= Math.abs(e.deltaY)) return;
      const max = el.scrollWidth - el.clientWidth;
      if (max <= 0) return;
      const atEdge = (e.deltaY < 0 && el.scrollLeft <= 0) || (e.deltaY > 0 && el.scrollLeft >= max);
      if (atEdge) return;
      e.preventDefault();
      el.scrollLeft += e.deltaY;
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => {
      el.removeEventListener("scroll", measure);
      el.removeEventListener("wheel", onWheel);
      ro?.disconnect();
    };
  }, [measure, tabs.length]);

  // Reveal the active tab by moving only the strip (scrollIntoView could jump the page).
  useEffect(() => {
    const el = scrollerRef.current;
    const tab = el?.querySelector<HTMLElement>('[aria-selected="true"]');
    if (!el || !tab) return;
    const left = tab.offsetLeft - 32;
    const right = tab.offsetLeft + tab.offsetWidth + 32;
    if (left < el.scrollLeft) el.scrollLeft = Math.max(0, left);
    else if (right > el.scrollLeft + el.clientWidth) el.scrollLeft = right - el.clientWidth;
  }, [active]);

  const nudge = (dir: -1 | 1) => {
    const el = scrollerRef.current;
    if (!el) return;
    const reduced = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    el.scrollBy({ left: dir * el.clientWidth * 0.6, behavior: reduced ? "auto" : "smooth" });
  };

  // WAI-ARIA tabs: arrows move focus and selection, Home/End jump.
  const onKeyDown = (e: KeyboardEvent) => {
    if (tabs.length === 0) return;
    const idx = Math.max(0, tabs.findIndex((t) => t.id === active));
    const next = ({
      ArrowRight: (idx + 1) % tabs.length,
      ArrowLeft: (idx - 1 + tabs.length) % tabs.length,
      Home: 0,
      End: tabs.length - 1,
    } as Record<string, number>)[e.key];
    if (next === undefined) return;
    e.preventDefault();
    onChange(tabs[next].id);
    scrollerRef.current?.querySelectorAll<HTMLElement>('[role="tab"]')[next]?.focus();
  };

  return (
    <div className="relative bg-[var(--bg-secondary)]">
      <div
        ref={scrollerRef}
        role="tablist"
        aria-label={ariaLabel}
        onKeyDown={onKeyDown}
        className="workspace-gutter flex items-stretch gap-4 border-b border-[var(--border)] overflow-x-auto overscroll-x-contain no-scrollbar select-none touch-pan-x"
      >
        {tabs.map((t, i) => {
          const selected = t.id === active;
          // Keep the strip reachable by keyboard even if `active` isn't listed.
          const tabbable = selected || (i === 0 && !tabs.some((x) => x.id === active));
          // Pin the accessible name to the text label so a transient badge can't change it.
          const ariaLabelText = typeof t.label === "string" ? t.label : undefined;
          return (
            <Fragment key={t.id}>
              {t.groupStart && (
                <span
                  aria-hidden="true"
                  className="flex shrink-0 items-center gap-2 self-center text-[10px] font-semibold uppercase tracking-wide text-fg-faint"
                >
                  <span className="h-4 w-px bg-border" />
                  {t.groupStart}
                </span>
              )}
              <button
                role="tab"
                type="button"
                aria-selected={selected}
                aria-label={ariaLabelText}
                tabIndex={tabbable ? 0 : -1}
                onClick={() => onChange(t.id)}
                className={`control-tap touch-manipulation shrink-0 inline-flex items-center gap-1.5 py-2.5 text-sm whitespace-nowrap border-b-2 -mb-px transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-accent ${
                  selected
                    ? "border-[var(--accent)] text-[var(--text-primary)] font-medium"
                    : "border-transparent text-[var(--text-secondary)] hover:text-[var(--text-primary)]"}`}
              >
                {t.icon && <span className="text-fg-subtle">{t.icon}</span>}
                <span>{t.label}</span>
                {t.badge}
              </button>
            </Fragment>
          );
        })}
      </div>
      {canLeft && <EdgeArrow side="left" onClick={() => nudge(-1)} />}
      {canRight && <EdgeArrow side="right" onClick={() => nudge(1)} />}
    </div>
  );
}

function EdgeArrow({ side, onClick }: { side: "left" | "right"; onClick: () => void }) {
  const Icon = side === "left" ? ChevronLeft : ChevronRight;
  return (
    <button
      type="button"
      aria-label={`Scroll tabs ${side}`}
      onClick={onClick}
      className={`absolute inset-y-0 w-8 flex items-center text-fg-muted hover:text-fg from-[var(--bg-secondary)] via-[var(--bg-secondary)] to-transparent ${
        side === "left" ? "bg-gradient-to-r left-0 justify-start pl-1" : "bg-gradient-to-l right-0 justify-end pr-1"}`}
    >
      <Icon size={14} />
    </button>
  );
}
