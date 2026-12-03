"use client";
// ADR-0043. Stacked-bar slider for the hot / warm / facts context split; the bar is 100% by construction.

import { useCallback, useEffect, useMemo, useRef, useState } from "react";

interface TierValue {
  hot: number;
  warm: number;
  facts: number;
}

interface Props {
  value: TierValue;
  onChange: (next: TierValue) => void;
  /** Disables drag and dims the bar (read-only preview). */
  readOnly?: boolean;
}

type HandleId = "hot-warm" | "warm-facts";

const MIN_SEGMENT = 5; // %; below this a segment becomes unhittable
const MAX_SEGMENT_END = 100 - MIN_SEGMENT;

const CHIPS = [
  { key: "hot", label: "Hot", align: "justify-start", className: "text-accent bg-accent/10 border-accent/30" },
  { key: "warm", label: "Warm", align: "justify-center", className: "text-amber-500 bg-amber-500/10 border-amber-500/30" },
  { key: "facts", label: "Facts", align: "justify-end", className: "text-teal-500 bg-teal-500/10 border-teal-500/30" },
] as const;

export function TierProportionBar({ value, onChange, readOnly = false }: Props) {
  const barRef = useRef<HTMLDivElement>(null);
  // Integer percentages summing to 100; fractions would create gaps and drift on drag.
  const normalised = useMemo(() => normaliseToHundred(value), [value]);
  const hotEnd = normalised.hot;
  const warmEnd = normalised.hot + normalised.warm;
  const [activeHandle, setActiveHandle] = useState<HandleId | null>(null);

  const onPointerDown = useCallback(
    (handle: HandleId) => (e: React.PointerEvent) => {
      if (readOnly) return;
      e.preventDefault();
      (e.target as HTMLElement).setPointerCapture(e.pointerId);
      setActiveHandle(handle);
    },
    [readOnly],
  );

  useEffect(() => {
    if (!activeHandle) return;
    const bar = barRef.current;
    if (!bar) return;

    const handleMove = (e: PointerEvent) => {
      const rect = bar.getBoundingClientRect();
      const xPct = clamp(((e.clientX - rect.left) / rect.width) * 100, 0, 100);
      onChange(updateAt(activeHandle, xPct, normalised));
    };
    const handleUp = () => setActiveHandle(null);
    const listeners = [["pointermove", handleMove], ["pointerup", handleUp], ["pointercancel", handleUp]] as const;
    for (const [event, listener] of listeners) document.addEventListener(event, listener);
    return () => {
      for (const [event, listener] of listeners) document.removeEventListener(event, listener);
    };
  }, [activeHandle, normalised, onChange]);

  // Arrow keys nudge by 1%, Shift+arrow by 5%.
  const onKeyDown = useCallback(
    (handle: HandleId) => (e: React.KeyboardEvent) => {
      if (readOnly) return;
      const step = e.shiftKey ? 5 : 1;
      let delta = 0;
      if (e.key === "ArrowRight" || e.key === "ArrowUp") delta = step;
      else if (e.key === "ArrowLeft" || e.key === "ArrowDown") delta = -step;
      else return;
      e.preventDefault();
      onChange(updateAt(handle, (handle === "hot-warm" ? hotEnd : warmEnd) + delta, normalised));
    },
    [readOnly, hotEnd, warmEnd, normalised, onChange],
  );

  const handles = [
    { id: "hot-warm", left: hotEnd, label: "Hot ↔ Warm split", min: MIN_SEGMENT, max: warmEnd - MIN_SEGMENT },
    { id: "warm-facts", left: warmEnd, label: "Warm ↔ Facts split", min: hotEnd + MIN_SEGMENT, max: MAX_SEGMENT_END },
  ] as const;

  return (
    <div className={`space-y-2 ${readOnly ? "opacity-60" : ""}`}>
      <div className="grid grid-cols-3 gap-1 text-[10px] font-medium uppercase tracking-wider">
        {CHIPS.map((chip) => (
          <div key={chip.key} className={`flex ${chip.align}`}>
            <span className={`inline-flex items-center gap-1 px-1.5 py-0.5 rounded border ${chip.className}`}>
              <span>{chip.label}</span>
              <span className="font-mono normal-case tracking-normal">{Math.round(normalised[chip.key])}%</span>
            </span>
          </div>
        ))}
      </div>

      <div
        ref={barRef}
        className="relative h-6 rounded-full bg-surface-3 border border-border overflow-hidden select-none"
        role="group"
        aria-label="Context tier proportions"
      >
        <div className="absolute inset-y-0 left-0 bg-accent/70" style={{ width: `${hotEnd}%` }} aria-hidden />
        <div className="absolute inset-y-0 bg-amber-500/70" style={{ left: `${hotEnd}%`, width: `${normalised.warm}%` }} aria-hidden />
        <div className="absolute inset-y-0 bg-teal-500/70" style={{ left: `${warmEnd}%`, right: 0 }} aria-hidden />
        {handles.map((handle) => (
          <div
            key={handle.id}
            role="slider"
            tabIndex={readOnly ? -1 : 0}
            aria-orientation="horizontal"
            aria-label={handle.label}
            aria-valuenow={handle.left}
            aria-valuemin={handle.min}
            aria-valuemax={handle.max}
            onPointerDown={onPointerDown(handle.id)}
            onKeyDown={onKeyDown(handle.id)}
            style={{ left: `calc(${handle.left}% - 9px)` }}
            className={[
              "absolute top-1/2 -translate-y-1/2 w-[18px] h-[18px] rounded-full",
              "bg-surface border-2 shadow-md transition-colors",
              readOnly ? "border-border cursor-default" : "border-fg-muted hover:border-accent cursor-ew-resize",
              activeHandle === handle.id ? "border-accent ring-2 ring-accent/30" : "",
              "focus:outline-none focus:border-accent focus:ring-2 focus:ring-accent/40",
            ].join(" ")}
          />
        ))}
      </div>

      <div className="rounded-lg border border-border bg-surface-3/50 p-2.5 space-y-1.5">
        <p className="text-[11px] font-semibold text-fg-subtle">
          What changes when you drag
        </p>
        <ul className="text-[11px] text-fg-muted space-y-1">
          <li>
            <span className="inline-block w-12 font-medium text-accent">Hot</span>
            Verbatim recent messages. More hot = the agent has more of this
            exact conversation in front of it.
          </li>
          <li>
            <span className="inline-block w-12 font-medium text-amber-500">Warm</span>
            A summary of older messages outside the hot window. More warm =
            better long-term recall of how we got here, less raw detail.
          </li>
          <li>
            <span className="inline-block w-12 font-medium text-teal-500">Facts</span>
            Hits from saved memory (preferences, domain notes). More facts =
            the agent draws on what you&apos;ve taught it across threads.
          </li>
        </ul>
        <p className="text-[10px] text-fg-faint pt-0.5">
          The bar is always 100% of the agent&apos;s input budget, so growing
          one tier shrinks the others. Arrow keys nudge by 1% (Shift+arrow
          by 5%).
        </p>
      </div>
    </div>
  );
}

function clamp(n: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, n));
}

// Moves one boundary (each segment keeps ≥ MIN_SEGMENT); only the two adjacent tiers redistribute.
function updateAt(handle: HandleId, endPct: number, { hot, facts }: TierValue): TierValue {
  if (handle === "hot-warm") {
    const newHot = Math.round(clamp(endPct, MIN_SEGMENT, 100 - facts - MIN_SEGMENT));
    return { hot: newHot, warm: 100 - newHot - facts, facts };
  }
  const boundary = Math.round(clamp(endPct, hot + MIN_SEGMENT, MAX_SEGMENT_END));
  return { hot, warm: boundary - hot, facts: 100 - boundary };
}

// Integer percents summing to 100 (facts absorbs rounding); defaults on a non-positive sum.
function normaliseToHundred(v: TierValue): TierValue {
  const sum = (Number(v.hot) || 0) + (Number(v.warm) || 0) + (Number(v.facts) || 0);
  if (sum <= 0) return { hot: 60, warm: 25, facts: 15 };
  const hot = Math.round((Number(v.hot) / sum) * 100);
  const warm = Math.round((Number(v.warm) / sum) * 100);
  return { hot, warm, facts: 100 - hot - warm };
}
