"use client";
import type { DashboardCurrencyInfo, DashboardMetrics } from "@/api/types";
import { sortTools, type ToolSort } from "@/lib/dashboard/sort";
import { AgentCostPie } from "./Donuts";
import { TOOL_SORT_OPTIONS } from "./dashboard-constants";
import { FilterSelect } from "./Cards";

const VERDICTS = [
  { min: 0.85, label: "keep", className: "bg-emerald-500/15 text-emerald-700 dark:text-emerald-300" },
  { min: 0.65, label: "review", className: "bg-amber-500/15 text-amber-700 dark:text-amber-300" },
  { min: -Infinity, label: "consider disable", className: "bg-rose-500/15 text-rose-700 dark:text-rose-300" },
];

interface ToolsAndAgentsRowProps {
  data: DashboardMetrics;
  toolSort: ToolSort;
  onToolSortChange: (sort: ToolSort) => void;
  effectiveTopAgents: DashboardMetrics["top_agents"];
  selectedDay: string | null;
  currencyInfo: DashboardCurrencyInfo;
}

export function ToolsAndAgentsRow({ data, toolSort, onToolSortChange, effectiveTopAgents, selectedDay, currencyInfo }: ToolsAndAgentsRowProps) {
  const sortedTools = sortTools(data.top_tools, toolSort);
  return (
    <div className="grid md:grid-cols-2 gap-4">
      <section className="rounded-2xl border border-[var(--border)] bg-[var(--bg-secondary)]/90 p-4 shadow-sm">
        <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
          <h3 className="text-sm font-medium text-[var(--text-primary)]">Favorite tools</h3>
          <FilterSelect value={toolSort} onChange={(v) => onToolSortChange(v as ToolSort)} options={TOOL_SORT_OPTIONS} />
        </div>
        <div className="space-y-2">
          {sortedTools.length === 0 ? (
            <p className="text-xs text-[var(--text-secondary)]">No tool calls recorded yet.</p>
          ) : (
            sortedTools.map((tool) => {
              const verdict = VERDICTS.find((v) => tool.score >= v.min) ?? VERDICTS[VERDICTS.length - 1];
              return (
                <div key={tool.name} className="rounded-lg bg-[var(--bg-primary)]/35 px-3 py-2">
                  <div className="grid grid-cols-[1fr_auto] items-center gap-2">
                    <div className="min-w-0">
                      <div className="truncate text-sm text-[var(--text-primary)]">{tool.name}</div>
                      <details className="group mt-1 text-[11px] text-[var(--text-secondary)]">
                        <summary className="cursor-pointer select-none marker:content-none">Advanced stats</summary>
                        <div className="mt-1">
                          score {tool.score.toFixed(2)} · {(tool.success_rate * 100).toFixed(1)}% success · {tool.call_count} calls · {tool.error_count} errors
                        </div>
                      </details>
                    </div>
                    <span className={`rounded px-1.5 py-0.5 text-[10px] font-medium ${verdict.className}`}>{verdict.label}</span>
                  </div>
                </div>
              );
            })
          )}
        </div>
      </section>

      <section className="rounded-2xl border border-[var(--border)] bg-[var(--bg-secondary)]/90 p-4 shadow-sm">
        <h3 className="text-sm font-medium text-[var(--text-primary)] mb-3">
          Agent cost hotspots
          {selectedDay ? <span className="ml-2 text-[11px] text-[var(--text-secondary)]">on {selectedDay}</span> : null}
        </h3>
        <AgentCostPie key={`agents-${selectedDay ?? "all"}`} agents={effectiveTopAgents.slice(0, 6)} currencyInfo={currencyInfo} />
      </section>
    </div>
  );
}
