"use client";
// Global loading-state store: components register as busy and the single
// top-level progress bar shows while the aggregate count is > 0.
import { useEffect, useState } from "react";

let activeCount = 0;
const listeners = new Set<(n: number) => void>();

function notify() {
  for (const l of listeners) l(activeCount);
}

// Returns a cleanup function — call it when work finishes (or on effect unmount).
export function startLoading(): () => void {
  activeCount += 1;
  notify();
  let cleared = false;
  return () => {
    if (cleared) return;
    cleared = true;
    activeCount = Math.max(0, activeCount - 1);
    notify();
  };
}

// Registers while `active` is true; unregisters when it flips false or on unmount.
export function useTrackLoading(active: boolean): void {
  useEffect(() => {
    if (!active) return;
    return startLoading();
  }, [active]);
}

// Activity label channel, independent of the loading count: callers push a
// human-readable "what's happening" label (e.g. "using web_search") onto a
// stack and the header renders the top entry.

interface ActivitySlot { id: number; label: string; inflightTools: number }

let activitySeq = 0;
const activityStack: ActivitySlot[] = [];
const activityListeners = new Set<(state: ActivityState) => void>();

export interface ActivityState {
  label: string | null;
  // Tools currently executing. The header ring pauses its drain while this
  // is non-zero, mirroring the wall-clock accounting in run-registry.
  inflightTools: number;
}

const IDLE: ActivityState = { label: null, inflightTools: 0 };

function currentActivity(): ActivityState {
  const top = activityStack[activityStack.length - 1];
  return top ? { label: top.label, inflightTools: top.inflightTools } : IDLE;
}

function notifyActivity() {
  const top = currentActivity();
  for (const l of activityListeners) l(top);
}

// Push a label and return handles for the same slot; updates keep the stack
// position so layered activities don't reorder.
export function pushActivity(label: string): {
  set: (next: string) => void;
  setInflightTools: (n: number) => void;
  clear: () => void;
} {
  const id = ++activitySeq;
  activityStack.push({ id, label, inflightTools: 0 });
  notifyActivity();
  const update = <K extends "label" | "inflightTools">(key: K, value: ActivitySlot[K]) => {
    const slot = activityStack.find((s) => s.id === id);
    if (slot && slot[key] !== value) {
      slot[key] = value;
      notifyActivity();
    }
  };
  return {
    set: (next: string) => update("label", next),
    setInflightTools: (n: number) => update("inflightTools", n),
    clear() {
      const idx = activityStack.findIndex((s) => s.id === id);
      if (idx >= 0) {
        activityStack.splice(idx, 1);
        notifyActivity();
      }
    },
  };
}

export function useActivity(): ActivityState {
  const [state, setState] = useState<ActivityState>(currentActivity);
  useEffect(() => {
    const fn = (v: ActivityState) => setState(v);
    activityListeners.add(fn);
    setState(currentActivity());
    return () => { activityListeners.delete(fn); };
  }, []);
  return state;
}

// Surface a labelled activity for as long as `active` holds. Lets load states
// (history, agent config, profile) report in the header rather than squatting
// in the composer placeholder, which should describe what typing will do.
export function useActivityWhile(active: boolean, label: string): void {
  useEffect(() => {
    if (!active) return;
    const slot = pushActivity(label);
    return () => slot.clear();
  }, [active, label]);
}
