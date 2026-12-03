"use client";

import { useEffect, useState } from "react";
import { api } from "@/api/client";
import type { AgentConfig } from "@/api/types";
import { errorMessage } from "@/lib/utils/error";

export const fieldClass = "w-full rounded border border-border bg-surface-2 p-2 text-xs text-fg";

/** Loads agents once and preselects the first; load failures go to `setError`. */
export function useAgentChoice(setError: (message: string) => void) {
  const [agents, setAgents] = useState<AgentConfig[]>([]);
  const [agentId, setAgentId] = useState("");
  useEffect(() => {
    let active = true;
    api.agents.list().then((items) => {
      if (active) { setAgents(items); setAgentId(items[0]?.id ?? ""); }
    }).catch((failure: unknown) => { if (active) setError(errorMessage(failure)); });
    return () => { active = false; };
  }, [setError]);
  return { agents, agentId, setAgentId };
}
