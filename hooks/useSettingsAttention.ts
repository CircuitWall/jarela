"use client";
import { useCallback, useEffect, useState } from "react";
import { api } from "@/api/client";
import { unified, useWindowEvents } from "@/hooks/hookUtils";

// Red-dot signal for Settings tabs: critical = "the agent can't run yet". Per-credential
// health is deliberately not probed here (that lives in CredentialsListPanel).
export type SettingsAttention = {
  any: boolean;
  models: boolean;
  credentials: boolean;
};

const EMPTY: SettingsAttention = { any: false, models: false, credentials: false };

export function useSettingsAttention() {
  const [state, setState] = useState<SettingsAttention>(EMPTY);

  const refresh = useCallback(async () => {
    try {
      const [models, integrations] = await Promise.all([api.models.list(), api.integrations.list()]);
      const noModels = models.length === 0;
      const noCreds = !integrations.statuses.some((s) => s.configured);
      setState({ any: noModels || noCreds, models: noModels, credentials: noCreds });
    } catch {
      // Server unreachable — leave the indicator off rather than flash a false positive.
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);
  useWindowEvents(["jarela:models-changed", "jarela:credentials-changed"], () => {
    void refresh();
  });

  return unified(state, { refresh });
}
