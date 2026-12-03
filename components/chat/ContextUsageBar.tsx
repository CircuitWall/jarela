"use client";
import { useState, type FC } from "react";
import { Brain, DatabaseZap, Layers } from "lucide-react";
import type { MessageUsage } from "@/api/types";

interface Props {
  usage: MessageUsage;
  // Thread-level cap, the 100% baseline for rows without their own snapshot.
  fallbackContextWindow: number;
}

function fmtTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return String(n);
}

interface Tier {
  label: string;
  color: string;
  fill: string;
  empty: string;
  title: string;
  hint: string;
  used: number;
  budget: number;
}

function usageTiers(usage: MessageUsage): Tier[] | null {
  const { hot_tokens: hot, warm_tokens: warm, facts_tokens: facts, overhead_tokens: overhead, hot_budget_tokens: hotBudget, warm_budget_tokens: warmBudget, facts_budget_tokens: factsBudget } = usage;
  if (hot === null || warm === null || facts === null || overhead === null || hotBudget === null || warmBudget === null || factsBudget === null) return null;
  return [
    { label: "Hot", color: "text-accent", fill: "bg-accent/70", empty: "bg-accent/15", title: "Hot — recent messages", hint: "Recent messages kept verbatim", used: hot, budget: hotBudget },
    { label: "Warm", color: "text-amber-500", fill: "bg-amber-500/70", empty: "bg-amber-500/15", title: "Warm — summarised older history", hint: "Older history compressed into rolling summary", used: warm, budget: warmBudget },
    { label: "Facts", color: "text-teal-500", fill: "bg-teal-500/70", empty: "bg-teal-500/15", title: "Facts — retrieved memory + recall", hint: "Retrieved long-term memory + recall snippets", used: facts, budget: factsBudget },
    // Overhead has no slider; its "budget" is what it consumed.
    { label: "Overhead", color: "text-fg-muted", fill: "bg-fg-faint/60", empty: "bg-fg-faint/15", title: "Overhead — system prompt + scaffolding", hint: "System prompt + per-message scaffolding", used: overhead, budget: overhead },
  ];
}

function slotTitle(tier: Tier): string {
  if (tier.label === "Overhead") return `${tier.title}\n${tier.used.toLocaleString()} tokens (no budget — measured after assembly)`;
  const pct = tier.budget > 0 ? Math.round((tier.used / tier.budget) * 100) : 0;
  return `${tier.title}\n${tier.used.toLocaleString()} / ${tier.budget.toLocaleString()} tokens used (${pct}%)`;
}

/**
 * Diagnostic bar under each assistant turn: full width is the context window, each tier's
 * slot width is its run-time budget and the filled part is what it used. Legacy rows without
 * tier columns fall back to a single "total input" segment.
 */
export function ContextUsageBar({ usage, fallbackContextWindow }: Props) {
  const [showDetails, setShowDetails] = useState(false);

  const cap = (usage.context_window_tokens ?? fallbackContextWindow) || 0;
  if (cap <= 0) return null;

  const tiers = usageTiers(usage);
  if (!tiers) {
    const usedPct = Math.min(100, (usage.input_tokens / cap) * 100);
    return (
      <div className="w-full">
        <div
          className="h-[3px] w-full overflow-hidden bg-surface-3"
          title={`${usage.input_tokens.toLocaleString()} / ${cap.toLocaleString()} input tokens (${usedPct.toFixed(1)}%) — tier breakdown unavailable on legacy rows`}
        >
          <div className="h-full bg-fg-faint/40" style={{ width: `${usedPct}%` }} />
        </div>
      </div>
    );
  }

  // ADR-0062 — prompt-cache tokens are disjoint from the fresh-input tiers.
  const thinkingTokens = usage.thinking_tokens ?? 0;
  const cacheRead = usage.cache_read_input_tokens ?? 0;
  const cacheCreation = usage.cache_creation_input_tokens ?? 0;
  const cacheActive = cacheRead > 0 || cacheCreation > 0;
  const promptUsed = tiers.reduce((sum, tier) => sum + tier.used, 0);
  const trailing = Math.max(0, cap - tiers.reduce((sum, tier) => sum + tier.budget, 0));
  const toPct = (n: number) => (n / cap) * 100;

  return (
    <div className="w-full">
      <button
        type="button"
        onClick={() => setShowDetails((v) => !v)}
        className="block w-full text-left"
        aria-label={`Context usage: ${fmtTokens(promptUsed)} of ${fmtTokens(cap)} tokens`}
        title={[
          `Context window: ${cap.toLocaleString()} tokens (the model's full capacity)`,
          `This turn's prompt used ${promptUsed.toLocaleString()} tokens`,
          `Reply generated: ${usage.output_tokens.toLocaleString()} tokens`,
          ...(cacheActive
            ? ["", `Prompt cache: ${cacheRead.toLocaleString()} read · ${cacheCreation.toLocaleString()} written`, "(cache reads bill at 0.1× input, writes at 1.25×)"]
            : []),
          "",
          "Each coloured slot's width = budget for that tier; filled portion = actually used.",
          "Red = tier overflowed its budget. Grey tail = headroom reserved for the reply.",
          "Click to expand numbers.",
        ].join("\n")}
      >
        <div className="flex h-[3px] w-full overflow-hidden bg-surface-3">
          {tiers.map((tier) => (
            <Slot
              key={tier.label}
              widthPct={toPct(tier.budget)}
              usedPct={tier.label === "Overhead" ? 100 : tier.budget > 0 ? (tier.used / tier.budget) * 100 : 0}
              fill={tier.fill}
              empty={tier.empty}
              overflow={tier.used > tier.budget}
              title={slotTitle(tier)}
            />
          ))}
          {trailing > 0 && <div className="h-full bg-surface-3" style={{ width: `${toPct(trailing)}%` }} aria-hidden title={`Reserved for reply: ${trailing.toLocaleString()} tokens (${Math.round((trailing/cap)*100)}% of window)`} />}
        </div>
      </button>
      {(thinkingTokens > 0 || cacheActive) && !showDetails && (
        <MetaChipRow thinking={thinkingTokens} cacheRead={cacheRead} cacheCreation={cacheCreation} />
      )}
      {showDetails && (
        <div className="mt-1 px-2 pb-1 grid grid-cols-2 gap-x-3 gap-y-0.5 text-[10px] text-fg-faint">
          {tiers.map((tier) => <Row key={tier.label} label={tier.label} color={tier.color} used={tier.used} budget={tier.budget} hint={tier.hint} />)}
          {cacheActive && (
            <span
              className="col-span-2 text-violet-500"
              title={[
                "Prompt cache. Reads bill at 0.1× input rate, writes at 1.25×.",
                `Read ${cacheRead.toLocaleString()} tokens.`,
                cacheCreation > 0 ? `Wrote ${cacheCreation.toLocaleString()} tokens.` : "",
              ].filter(Boolean).join(" ")}
            >
              <span className="text-violet-500">Cache</span>{" "}
              read {fmtTokens(cacheRead)}
              {cacheCreation > 0 ? ` · created ${fmtTokens(cacheCreation)}` : ""}
            </span>
          )}
          {thinkingTokens > 0 && (
            <span className="col-span-2 text-fg-faint/70" title="Thinking/reasoning tokens — already included in output_tokens for billing.">
              <span>Thinking</span> {fmtTokens(thinkingTokens)}
            </span>
          )}
          <span
            className="col-span-2 mt-0.5 border-t border-border pt-0.5"
            title={`Output: tokens the model generated in its reply.\nWindow: total context capacity of this model.`}
          >
            Output: {fmtTokens(usage.output_tokens)} · Window: {fmtTokens(cap)}
          </span>
        </div>
      )}
    </div>
  );
}

function Slot({ widthPct, usedPct, fill, empty, overflow, title }: { widthPct: number; usedPct: number; fill: string; empty: string; overflow: boolean; title?: string }) {
  if (widthPct <= 0) return null;
  const filledOfSlot = Math.min(100, Math.max(0, usedPct));
  return (
    <div className={`relative h-full ${empty}`} style={{ width: `${widthPct}%` }} title={title}>
      <div className={`absolute inset-y-0 left-0 ${overflow ? "bg-rose-500/80" : fill}`} style={{ width: `${filledOfSlot}%` }} />
    </div>
  );
}

function Row({ label, color, used, budget, hint }: { label: string; color: string; used: number; budget: number; hint?: string }) {
  const pct = budget > 0 ? Math.min(999, Math.round((used / budget) * 100)) : 0;
  return (
    <span title={hint}>
      <span className={color}>{label}</span> {fmtTokens(used)}
      <span className="text-fg-faint/70"> / {fmtTokens(budget)} ({pct}%)</span>
    </span>
  );
}

// Display-only chip shaped like MetaRow.
function Chip({ icon: Icon, label, title, accent }: {
  icon: FC<{ size?: number; className?: string }>;
  label: string;
  title?: string;
  accent?: string;
}) {
  return (
    <span
      className={`inline-flex items-center gap-1 rounded border bg-surface-2/40 px-1.5 py-0.5 text-[10px] ${accent ?? "border-border/40 text-fg-faint/70"}`}
      title={title}
    >
      <Icon size={9} className="shrink-0 opacity-60" />
      {label}
    </span>
  );
}

function MetaChipRow({ thinking, cacheRead, cacheCreation }: { thinking: number; cacheRead: number; cacheCreation: number }) {
  if (thinking === 0 && cacheRead === 0 && cacheCreation === 0) return null;
  return (
    <div className="mt-0.5 px-2 flex flex-wrap items-center gap-1">
      {thinking > 0 && (
        <Chip
          icon={Brain}
          label={`${fmtTokens(thinking)} thinking`}
          title="Thinking/reasoning tokens — billed at output rate, already included in turn cost."
          accent="border-violet-400/20 text-violet-600/70 dark:text-violet-300/50"
        />
      )}
      {cacheRead > 0 && (
        <Chip
          icon={DatabaseZap}
          label={`${fmtTokens(cacheRead)} cached`}
          title={`${cacheRead.toLocaleString()} tokens served from prompt cache (billed at 0.1× input rate).`}
          accent="border-sky-400/20 text-sky-600/70 dark:text-sky-300/50"
        />
      )}
      {cacheCreation > 0 && (
        <Chip
          icon={Layers}
          label={`${fmtTokens(cacheCreation)} written`}
          title={`${cacheCreation.toLocaleString()} tokens written to prompt cache (billed at 1.25× input rate).`}
          accent="border-amber-400/20 text-amber-600/70 dark:text-amber-300/50"
        />
      )}
    </div>
  );
}
