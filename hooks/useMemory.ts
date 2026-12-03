"use client";
import { useCallback } from "react";
import { api } from "@/api/client";
import type { MemoryItem } from "@/api/types";
import { unified } from "@/hooks/hookUtils";
import { useListState } from "@/hooks/useListState";

const matches = (i: MemoryItem, ns: string, key: string) => i.namespace === ns && i.key === key;

export function useMemory(namespace?: string, search?: string) {
  const { items, setItems, loading, error, refresh } = useListState<MemoryItem>({
    loader: () => api.memory.list(namespace, search),
  });

  const create = useCallback(async (ns: string, key: string, value: unknown) => {
    const item = await api.memory.create(ns, key, value);
    setItems((p) => [item, ...p]);
    return item;
  }, [setItems]);

  const update = useCallback(async (ns: string, key: string, value: unknown) => {
    const item = await api.memory.update(ns, key, value);
    setItems((p) => p.map((i) => (matches(i, ns, key) ? item : i)));
    return item;
  }, [setItems]);

  const remove = useCallback(async (ns: string, key: string) => {
    await api.memory.delete(ns, key);
    setItems((p) => p.filter((i) => !matches(i, ns, key)));
  }, [setItems]);

  return unified({ items, loading, error }, { refresh, create, update, remove });
}
