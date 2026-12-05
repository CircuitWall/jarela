"use client";

import { useCallback, useEffect, useState } from "react";
import { api, type EnvSettingEntry } from "@/api/client";
import { refreshRuntimeConfig } from "@/api/runtime-config";

export type EnvSettingRow = EnvSettingEntry;

export function useEnvSettings() {
  const [rows, setRows] = useState<EnvSettingRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const body = await api.env.list();
      setRows(body.entries);
      setError(null);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const save = useCallback(async (name: string, value: string | null) => {
    const body = await api.env.save(name, value);
    refreshRuntimeConfig();
    await load();
    return body;
  }, [load]);

  /** Patch several env vars atomically (one request, one validation pass). */
  const saveMany = useCallback(async (updates: readonly { name: string; value: string | null }[]) => {
    if (updates.length === 0) return;
    await api.env.saveMany(updates);
    refreshRuntimeConfig();
    await load();
  }, [load]);

  return {
    rows,
    loading,
    error,
    setError,
    reload: load,
    save,
    saveMany,
  };
}
