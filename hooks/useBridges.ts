"use client";
import { useCallback } from "react";
import { api } from "@/api/client";
import type {
  Bridge,
  BridgeIn,
  BridgePatch,
  BridgeRoute,
  BridgeRouteIn,
  BridgeRoutePatch,
  BridgeIgnore,
  BridgeIgnoreIn,
} from "@/api/types";
import { unified } from "@/hooks/hookUtils";
import { useListState } from "@/hooks/useListState";

function selectedBridge(bridge_id: string | null): string {
  if (!bridge_id) throw new Error("No bridge selected");
  return bridge_id;
}

export function useBridges() {
  const { items: bridges, setItems: setBridges, loading, error, refresh } = useListState<Bridge>({
    loader: () => api.bridges.list(),
  });

  const create = useCallback(async (data: BridgeIn) => {
    const b = await api.bridges.create(data);
    setBridges((p) => [...p, b]);
    return b;
  }, [setBridges]);

  const update = useCallback(async (id: string, patch: BridgePatch) => {
    const b = await api.bridges.update(id, patch);
    setBridges((p) => p.map((x) => (x.id === id ? b : x)));
    return b;
  }, [setBridges]);

  const remove = useCallback(async (id: string) => {
    await api.bridges.delete(id);
    setBridges((p) => p.filter((x) => x.id !== id));
  }, [setBridges]);

  const pair = useCallback(async (id: string) => {
    await api.bridges.pair(id);
  }, []);

  return unified({ bridges, loading, error }, { refresh, create, update, remove, pair });
}

export function useBridgeRoutes(bridge_id: string | null) {
  const { items: routes, setItems: setRoutes, loading, error, refresh } = useListState<BridgeRoute>({
    loader: () => api.bridges.routes.list(bridge_id!),
    enabled: !!bridge_id,
    onDisabled: () => setRoutes([]),
  });

  const create = useCallback(async (data: BridgeRouteIn) => {
    const r = await api.bridges.routes.create(selectedBridge(bridge_id), data);
    setRoutes((p) => [...p, r]);
    return r;
  }, [bridge_id, setRoutes]);

  const update = useCallback(async (route_id: string, patch: BridgeRoutePatch) => {
    const r = await api.bridges.routes.update(selectedBridge(bridge_id), route_id, patch);
    setRoutes((p) => p.map((x) => (x.id === route_id ? r : x)));
    return r;
  }, [bridge_id, setRoutes]);

  const remove = useCallback(async (route_id: string) => {
    await api.bridges.routes.delete(selectedBridge(bridge_id), route_id);
    setRoutes((p) => p.filter((x) => x.id !== route_id));
  }, [bridge_id, setRoutes]);

  return unified({ routes, loading, error }, { refresh, create, update, remove });
}

/** Per-bridge chat blocklist: the router drops these chats before any agent runs. */
export function useBridgeIgnores(bridge_id: string | null) {
  const { items: ignores, setItems: setIgnores, loading, error, refresh } = useListState<BridgeIgnore>({
    loader: () => api.bridges.ignores.list(bridge_id!),
    enabled: !!bridge_id,
    onDisabled: () => setIgnores([]),
  });

  const add = useCallback(async (data: BridgeIgnoreIn) => {
    const r = await api.bridges.ignores.add(selectedBridge(bridge_id), data);
    setIgnores((p) => (p.some((x) => x.remote_jid === r.remote_jid) ? p : [...p, r]));
    return r;
  }, [bridge_id, setIgnores]);

  const remove = useCallback(async (remote_jid: string) => {
    await api.bridges.ignores.remove(selectedBridge(bridge_id), remote_jid);
    setIgnores((p) => p.filter((x) => x.remote_jid !== remote_jid));
  }, [bridge_id, setIgnores]);

  return unified({ ignores, loading, error }, { refresh, add, remove });
}
