"use client";
import { useEffect, useState } from "react";

let activeCount = 0;
const listeners = new Set<(n: number) => void>();

function notify() {
  for (const l of listeners) l(activeCount);
}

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

export function useTrackLoading(active: boolean): void {
  useEffect(() => {
    if (!active) return;
    return startLoading();
  }, [active]);
}

interface ActivitySlot { id: number; label: string; inflightTools: number }

let activitySeq = 0;
const activityStack: ActivitySlot[] = [];
const activityListeners = new Set<(state: ActivityState) => void>();

export interface ActivityState {
  label: string | null;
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

export function useActivityWhile(active: boolean, label: string): void {
  useEffect(() => {
    if (!active) return;
    const slot = pushActivity(label);
    return () => slot.clear();
  }, [active, label]);
}
