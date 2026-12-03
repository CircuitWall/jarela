"use client";
import { Fragment, useState, type ReactNode } from "react";
import { EyeOff } from "lucide-react";
import type { AgentConfig } from "@/api/types";
import type { AgentModelStatus } from "@/lib/agents/effective-model";
import { pushToast } from "@/lib/ui/toasts";
import { AgentModelBadge } from "./AgentModelBadge";

export type CardAction = "toggle" | "run" | "cancel";

export function systemToast(sourceLabel: string, title: string, body: string, ttl = 3000, kind: "info" | "error" = "info") {
  pushToast({ kind, source: "system", sourceLabel, title, body, agent_id: null, thread_id: null, ttl });
}

export function clip(text: string, max: number) {
  return `${text.slice(0, max)}${text.length > max ? "…" : ""}`;
}

export function isOverdue(item: { last_error?: string | null; next_run_at: string }) {
  return !item.last_error && new Date(item.next_run_at).getTime() < Date.now() - 60_000;
}

// One card action runs at a time; the state lives on the card so it survives collapsing.
export function useCardActions() {
  const [busy, setBusy] = useState<CardAction | null>(null);
  async function run(key: CardAction, action: () => Promise<unknown> | unknown) {
    if (busy) return;
    setBusy(key);
    try { await action(); }
    finally { setBusy(null); }
  }
  return { busy, run };
}

/** Card summary line: separates every present item with a middle dot. */
export function CardMeta({ items }: { items: ReactNode[] }) {
  const present = items.filter(Boolean);
  return (
    <div className="flex items-center gap-2 mt-1 text-[11px] text-fg-faint flex-wrap">
      {present.map((item, index) => (
        <Fragment key={index}>
          {index > 0 && <span>·</span>}
          {item}
        </Fragment>
      ))}
    </div>
  );
}

/** Trailing summary items shared by task and watcher cards. */
export function cardStatusItems(agent: AgentConfig | undefined, modelStatus: AgentModelStatus | null, silent: boolean | undefined, silentTitle: string) {
  return [
    agent && <span className="truncate">{agent.name}</span>,
    modelStatus && modelStatus.state !== "ok" && <AgentModelBadge status={modelStatus} />,
    silent && (
      <span className="inline-flex items-center gap-0.5 text-fg-faint" title={silentTitle}>
        <EyeOff size={10} /> silent
      </span>
    ),
  ];
}

export function AgentOptions({ agents, currentId }: { agents: Record<string, AgentConfig>; currentId: string }) {
  const list = Object.values(agents);
  return (
    <>
      {list.length === 0 && <option value={currentId}>{currentId}</option>}
      {list.sort((a, b) => a.name.localeCompare(b.name)).map((a) => (
        <option key={a.id} value={a.id}>{a.name}</option>
      ))}
    </>
  );
}
