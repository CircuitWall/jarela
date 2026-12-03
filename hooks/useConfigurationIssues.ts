"use client";
import { useEffect, useRef } from "react";
import { api } from "@/api/client";
import type { AgentConfig, ModelConfig } from "@/api/types";
import { agentModelStatus } from "@/lib/agents/effective-model";
import { dismissToast, pushToast } from "@/lib/ui/toasts";

// Stable per-issue ids so refreshes dedupe toasts and dismiss them once fixed.
type IssueId =
  | `no-models`
  | `no-default-model`
  | `agent-missing-model:${string}`
  | `agent-no-model:${string}`;

interface Issue {
  id: IssueId;
  kind: "error" | "info";
  title: string;
  body: string;
  href: string;
  hrefLabel: string;
}

function collectIssues(models: ModelConfig[], agents: AgentConfig[]): Issue[] {
  const issues: Issue[] = [];
  const modelsLink = { href: "?tab=models", hrefLabel: "Open Models →" };
  if (models.length === 0) {
    issues.push({
      id: "no-models",
      kind: "error",
      title: "No model configured",
      body: "Agents can't run until at least one model config exists.",
      ...modelsLink,
    });
  } else if (!models.some((m) => m.is_default)) {
    issues.push({
      id: "no-default-model",
      kind: "info",
      title: "No default model set",
      body: "Agents without an explicit model will fail. Pick one default.",
      ...modelsLink,
    });
  }
  for (const a of agents) {
    if (agentModelStatus(a, models).state !== "no-model") continue;
    issues.push({
      id: `agent-no-model:${a.id}`,
      kind: "error",
      title: `Agent "${a.name}" has no model`,
      body: "Pick a model or set a workspace default.",
      href: `?tab=agents&item=${encodeURIComponent(a.id)}`,
      hrefLabel: "Fix in Agents →",
    });
  }
  return issues;
}

async function reconcileIssues(active: Map<IssueId, string>, isCancelled: () => boolean) {
  let models, agents;
  try {
    [models, agents] = await Promise.all([api.models.list({ force: true }), api.agents.list()]);
  } catch {
    return; // server unreachable — don't fight the offline banner
  }
  if (isCancelled()) return;

  const next = new Set<IssueId>();
  for (const { id, ...issue } of collectIssues(models, agents)) {
    next.add(id);
    if (active.has(id)) continue; // already shown — keep stable
    active.set(id, pushToast({
      ...issue,
      source: "system",
      sourceLabel: "Configuration",
      agent_id: null,
      thread_id: null,
      ttl: 0, // sticky until fixed
    }));
  }
  for (const [id, toastId] of active.entries()) {
    if (next.has(id)) continue;
    dismissToast(toastId);
    active.delete(id);
  }
}

/**
 * Surfaces model/agent configuration issues as sticky toasts with deep links, and
 * reconciles on every model/agent change so resolved issues auto-dismiss.
 */
export function useConfigurationIssues(): void {
  const activeRef = useRef<Map<IssueId, string>>(new Map());

  useEffect(() => {
    let cancelled = false;
    const refresh = () => {
      void reconcileIssues(activeRef.current, () => cancelled);
    };
    refresh();
    window.addEventListener("jarela:models-changed", refresh);
    window.addEventListener("jarela:agents-changed", refresh);
    return () => {
      cancelled = true;
      window.removeEventListener("jarela:models-changed", refresh);
      window.removeEventListener("jarela:agents-changed", refresh);
    };
  }, []);
}
