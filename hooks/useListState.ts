"use client";
import { useCallback, useEffect, useRef, useState } from "react";
import { useWindowEvents } from "@/hooks/hookUtils";

export interface UseListStateOptions<T> {
  loader: () => Promise<T[]>;
  eventName?: string;
  eventLoader?: () => Promise<T[]>;
  enabled?: boolean;
  initialLoading?: boolean;
  onDisabled?: () => void;
}

export interface UseListStateResult<T> {
  items: T[];
  setItems: React.Dispatch<React.SetStateAction<T[]>>;
  loading: boolean;
  error: string | null;
  refresh: () => Promise<void>;
}

export type UnifiedHookResult<TState extends object, TCommands extends object> = {
  state: TState;
  commands: TCommands;
} & TState & TCommands;

/**
 * Shared async list state primitive: `items`, explicit `loading`/`error`, and `refresh()`
 * as the single reload command. Late results from superseded requests are dropped.
 */
export function useListState<T>({
  loader,
  eventName,
  eventLoader,
  enabled = true,
  initialLoading = false,
  onDisabled,
}: UseListStateOptions<T>): UseListStateResult<T> {
  const [items, setItems] = useState<T[]>([]);
  const [loading, setLoading] = useState(initialLoading);
  const [error, setError] = useState<string | null>(null);
  const loaderRef = useRef(loader);
  const eventLoaderRef = useRef(eventLoader);
  const onDisabledRef = useRef(onDisabled);
  const requestIdRef = useRef(0);

  useEffect(() => {
    loaderRef.current = loader;
    eventLoaderRef.current = eventLoader;
    onDisabledRef.current = onDisabled;
  }, [loader, eventLoader, onDisabled]);

  const load = useCallback(async (source: () => Promise<T[]>) => {
    if (!enabled) {
      requestIdRef.current += 1;
      onDisabledRef.current?.();
      return;
    }
    const requestId = ++requestIdRef.current;
    setLoading(true);
    setError(null);
    try {
      const nextItems = await source();
      if (requestId === requestIdRef.current) setItems(nextItems);
    } catch (e) {
      if (requestId === requestIdRef.current) {
        setError(e instanceof Error ? e.message : "Failed to load list");
        setItems([]);
      }
    } finally {
      if (requestId === requestIdRef.current) setLoading(false);
    }
  }, [enabled]);

  const refresh = useCallback(() => load(() => loaderRef.current()), [load]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  useWindowEvents(eventName ? [eventName] : [], () => {
    void load(() => (eventLoaderRef.current ?? loaderRef.current)());
  });

  return { items, setItems, loading, error, refresh };
}
