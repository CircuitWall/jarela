"use client";
import { useEffect, useRef } from "react";
import type { UnifiedHookResult } from "@/hooks/useListState";

/** Builds the `{ state, commands }` result plus its flat compatibility fields. */
export function unified<S extends object, C extends object>(state: S, commands: C): UnifiedHookResult<S, C> {
  return { state, commands, ...state, ...commands };
}

/** Subscribes to window events (e.g. `jarela:<resource>-changed`) with a latest-handler ref. */
export function useWindowEvents(names: readonly string[], onEvent: () => void): void {
  const handlerRef = useRef(onEvent);
  handlerRef.current = onEvent;
  const key = names.join("|");

  useEffect(() => {
    if (!key || typeof window === "undefined") return;
    const events = key.split("|");
    const listener = () => handlerRef.current();
    for (const name of events) window.addEventListener(name, listener);
    return () => {
      for (const name of events) window.removeEventListener(name, listener);
    };
  }, [key]);
}

/** Wraps a mutation so it awaits the hook's one refresh path before resolving. */
export function thenRefresh<A extends unknown[], R>(call: (...args: A) => Promise<R>, refresh: () => Promise<void>) {
  return async (...args: A): Promise<R> => {
    const result = await call(...args);
    await refresh();
    return result;
  };
}
