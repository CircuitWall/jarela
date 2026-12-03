"use client";
import { useCallback, useEffect, useRef, useState } from "react";
import { api } from "@/api/client";
import type { DreamKind, DreamingOverview, DreamingPatch, DreamingSettingsPatch, ModelConfig } from "@/api/types";
import { errorMessage } from "@/lib/utils/error";

export function useDreaming() {
  const [overview, setOverview] = useState<DreamingOverview | null>(null);
  const [models, setModels] = useState<ModelConfig[]>([]);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const requestId = useRef(0);

  const load = useCallback(async () => {
    const id = ++requestId.current;
    try {
      const next = await api.dreaming.getOverview();
      if (id === requestId.current) setOverview(next);
    } catch (err) {
      if (id === requestId.current) setError(errorMessage(err));
    } finally {
      if (id === requestId.current) setLoading(false);
    }
  }, []);

  useEffect(() => { void load(); }, [load]);

  useEffect(() => {
    let cancelled = false;
    void api.models.list()
      .then((next) => { if (!cancelled) setModels(next.filter((model) => model.enabled !== false)); })
      .catch(() => { /* the model picker falls back to inherit */ });
    return () => { cancelled = true; };
  }, []);

  // Poll only while a dream runs; keyed on its start time so responses don't restart the poll.
  const runningSince = overview?.running?.started_at ?? null;
  useEffect(() => {
    if (!runningSince) return;
    const timer = setInterval(() => {
      void api.dreaming.getOverview().then(setOverview).catch(() => undefined);
    }, 2_000);
    return () => clearInterval(timer);
  }, [runningSince]);

  const update = useCallback(async (patch: DreamingPatch) => {
    setBusy(true);
    setError(null);
    try {
      const next = await api.dreaming.update(patch);
      requestId.current += 1;
      setOverview(next);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }, []);

  const saveSettings = useCallback((patch: DreamingSettingsPatch) => update({ settings: patch }), [update]);

  const setAgentEnabled = useCallback(
    (agentId: string, enabled: boolean) => update({ agent: { agent_id: agentId, enabled } }), [update]);

  const dreamNow = useCallback(async (agentId: string, kind: DreamKind) => {
    setBusy(true);
    setError(null);
    try {
      await api.dreaming.run({ agent_id: agentId, kind, force: true });
      await load();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }, [load]);

  return { overview, models, loading, busy, error, refresh: load, saveSettings, setAgentEnabled, dreamNow };
}
