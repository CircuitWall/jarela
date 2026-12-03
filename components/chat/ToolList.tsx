"use client";
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Bot, Brain, CalendarDays, Check, ChevronRight, ClipboardCheck, FileText, FolderSearch, FolderTree, Globe, Image as ImageIcon, Inbox, Info, KeyRound, ListTree, MapPin, Mic, Plug, Power, Timer, Terminal, Wrench, X, type LucideIcon } from "lucide-react";
import { Badge } from "@/components/ui/Badge";
import { CollapseChevron } from "@/components/ui/CollapseChevron";
import { WorkflowChecklist, type WorkflowChecklistItemView, type WorkflowChecklistStatus } from "@/components/ui/WorkflowChecklist";
import { useWorkflowStepRetry } from "./workflow-step-retry";
import { StructuredTurnCard, type TurnSection } from "@/components/chat/StructuredTurnCard";
import { MetaRow } from "@/components/ui/MetaRow";
import { ProviderLogo, brandSlugForToolName } from "@/components/models/ProviderLogo";
import { api } from "@/api/client";
import { LocalFileAction } from "@/components/ui/LocalFileAction";
import { LinkifiedText } from "@/components/ui/LinkifiedText";
import { isLocalFilePath } from "@/lib/ui/local-file";
import type { CodexDelegateJobStatus } from "@/api/types";

// Per-family glyphs, matched as an exact name or `<key>_` prefix; longest key wins.
const ICON_FAMILIES: ReadonlyArray<readonly [LucideIcon, readonly string[]]> = [
  [Globe, ["browser", "web"]],
  [CalendarDays, ["calendar"]],
  [FolderSearch, ["documents"]],
  [FileText, ["file"]],
  [Brain, ["memory"]],
  [FolderTree, ["workspace"]],
  [Terminal, ["local_exec", "terminal"]],
  [Bot, ["delegate_to_agent", "claude_delegate", "codex_delegate"]],
  [ImageIcon, ["generate_image"]],
  [Mic, ["generate_voice"]],
  [Inbox, ["tool_result"]],
  [Timer, ["schedule", "cancel_scheduled_task", "cancel_watcher", "list_scheduled_tasks", "list_watchers"]],
  [ClipboardCheck, ["propose_config_change", "check_proposal"]],
  [Power, ["restart_server"]],
  [KeyRound, ["set_env_var"]],
  [MapPin, ["get_user_location"]],
  [Plug, ["list_integrations", "get_integration_setup", "list_mcp_servers"]],
  [Info, ["list_providers", "describe_provider", "describe_extension_surfaces"]],
  [ListTree, ["list_reaction_scripts"]],
  [Wrench, ["list_tools"]],
];

const INTERNAL_TOOL_ICONS_SORTED = ICON_FAMILIES
  .flatMap(([Icon, keys]) => keys.map((key) => [key, Icon] as const))
  .sort((a, b) => b[0].length - a[0].length);

function ToolIcon({ toolName }: { toolName: string }) {
  const slug = brandSlugForToolName(toolName);
  if (slug) {
    return (
      <span className="shrink-0 text-fg-faint" aria-hidden>
        <ProviderLogo name={slug} size={11} />
      </span>
    );
  }
  const lower = toolName.toLowerCase();
  const Icon = INTERNAL_TOOL_ICONS_SORTED.find(([key]) => lower === key || lower.startsWith(key + "_"))?.[1] ?? Wrench;
  return <Icon size={11} className="shrink-0 text-fg-faint" aria-hidden />;
}

export interface ToolEvent {
  id: string;
  // "progress" may repeat between "call" and "result"; its payload is step text (ADR-0073).
  phase: "call" | "result" | "progress";
  name: string;
  payload: unknown;
}

// Mirrors lib/tools/support/wallclock.ts; progress-bar denominator when no `deadline_ms`.
const DEFAULT_DEADLINE_MS = 120_000;
// Wrapper-injected transport fields hidden from argument summaries.
const HIDDEN_ARG_KEYS = new Set(["deadline_ms", "async_run", "stream"]);
// Above this many calls the cards collapse into one live summary line.
const COLLAPSE_THRESHOLD = 3;

export function ToolList({ events, errorsOnly = false }: { events: ToolEvent[]; errorsOnly?: boolean }) {
  const groups = useMemo(() => {
    const all = groupByCallId(events);
    return errorsOnly ? all.filter((group) => group.status === "error") : all;
  }, [events, errorsOnly]);
  // First-seen instant per call id so progress bars survive re-renders.
  const startedAtRef = useRef<Map<string, number>>(new Map());
  for (const g of groups) {
    if (!startedAtRef.current.has(g.id)) startedAtRef.current.set(g.id, Date.now());
  }
  const [expanded, setExpanded] = useState(false);
  if (groups.length === 0) return null;
  if (!expanded && groups.length > COLLAPSE_THRESHOLD) {
    return (
      <div className="w-full min-w-0 max-w-full">
        <CollapsedSummary groups={groups} onExpand={() => setExpanded(true)} />
      </div>
    );
  }
  return (
    <div className="w-full min-w-0 max-w-full flex flex-col gap-1">
      {groups.length > COLLAPSE_THRESHOLD && (
        <button
          onClick={() => setExpanded(false)}
          className="self-start text-[10px] uppercase tracking-wide text-fg-faint hover:text-fg-muted px-1"
        >
          collapse
        </button>
      )}
      {groups.map((g) => (
        <ToolCallCard key={g.id} group={g} startedAt={startedAtRef.current.get(g.id) ?? Date.now()} />
      ))}
    </div>
  );
}

const TOP_BUCKETS = 3;

function isInFlight(status: ToolCallGroup["status"]): boolean {
  return status === "running" || status === "async";
}

function CollapsedSummary({ groups, onExpand }: { groups: ToolCallGroup[]; onExpand: () => void }) {
  const byName = new Map<string, { count: number; running: number }>();
  for (const g of groups) {
    const slot = byName.get(g.name) ?? { count: 0, running: 0 };
    slot.count += 1;
    if (isInFlight(g.status)) slot.running += 1;
    byName.set(g.name, slot);
  }
  const ranked = [...byName.keys()].sort((a, b) => byName.get(b)!.count - byName.get(a)!.count);
  const visible = ranked.slice(0, TOP_BUCKETS);
  const hiddenCount = ranked.length - visible.length;
  return (
    <MetaRow fullWidth onClick={onExpand} aria-label={`expand ${groups.length} tool calls`}>
      <ChevronRight size={9} className="shrink-0 text-fg-faint/70" />
      <ToolIcon toolName={visible[0] ?? ""} />
      <span className="truncate flex-1 min-w-0 text-fg-muted">
        {visible.map((name, i) => {
          const slot = byName.get(name)!;
          const countLabel = slot.running > 0
            ? `${slot.count - slot.running}/${slot.count}`
            : slot.count > 1 ? `×${slot.count}` : null;
          return (
            <span key={name}>
              {i > 0 && <span className="text-fg-faint"> · </span>}
              <span className="font-medium">{name}</span>
              {countLabel && <span className="text-fg-faint"> {countLabel}</span>}
            </span>
          );
        })}
        {hiddenCount > 0 && <span className="text-fg-faint"> · +{hiddenCount} more</span>}
      </span>
    </MetaRow>
  );
}

interface ToolCallGroup {
  id: string;
  name: string;
  args: unknown;
  result: unknown;
  deadlineMs: number;
  status: "running" | "ok" | "error" | "async";
  // workflow_progress only: times each step has entered `checking` in this message.
  workflowAttempts?: Readonly<Record<string, number>>;
  // The result arrived via a later tool_result_get rather than a direct return.
  readByAgent: boolean;
  // tool_result_get groups merged into their async handoff card; not rendered.
  absorbed: boolean;
  // Reached through the `invoke_tool` dispatcher; name/args are the real target.
  viaInvokeTool: boolean;
  // "progress" step text (ADR-0073).
  steps: string[];
}

function resultStatus(payload: unknown): ToolCallGroup["status"] {
  if (isErrorPayload(payload)) return "error";
  return isAsyncHandoffPayload(payload) ? "async" : "ok";
}

function applyEvent(g: ToolCallGroup, ev: ToolEvent) {
  if (!g.name && ev.name) g.name = ev.name;
  if (ev.phase === "call") {
    g.args = unwrapLangChainSerializable(ev.payload);
    const target = g.name === "invoke_tool" ? readInvokeToolTarget(g.args) : null;
    if (target) {
      g.name = target.name;
      g.args = target.args;
      g.viaInvokeTool = true;
    }
    const d = readDeadlineMs(g.args);
    if (d) g.deadlineMs = d;
    return;
  }
  if (ev.phase === "progress") {
    if (typeof ev.payload === "string" && ev.payload) g.steps.push(ev.payload);
    return;
  }
  const raw = unwrapLangChainSerializable(ev.payload);
  // History without call args still names the invoke_tool target in the result envelope.
  if (!g.viaInvokeTool && g.name === "invoke_tool") {
    const target = coerceObject(raw)?.tool;
    if (typeof target === "string" && target.trim()) {
      g.name = target.trim();
      g.viaInvokeTool = true;
    }
  }
  g.result = g.viaInvokeTool ? unwrapInvokeToolResult(raw) : raw;
  g.status = resultStatus(g.result);
}

// Merges a `tool_result_get` reaper into its async handoff so one card shows one operation.
function absorbReaper(g: ToolCallGroup, byAsyncKey: Map<string, ToolCallGroup>) {
  // The reaper result echoes `key` and `tool` (lib/tools/support/async-results-tool.ts),
  // so pairing still works when the stream lost the args.
  const reaped = coerceObject(g.result);
  const targetKey = stringField(g.args, "key") ?? stringField(reaped, "key");
  const target = targetKey ? byAsyncKey.get(targetKey) : undefined;
  if (!target) return;
  target.readByAgent = true;
  if (!target.name) {
    const inferred = stringField(reaped, "tool");
    if (inferred) target.name = inferred;
  }
  // While the reaper is in flight the target stays "async".
  if (g.status !== "running") {
    const unwrapped = unwrapReaperResult(g.result);
    // The async store persists a stringified ToolMessage, so peel that layer too.
    if (unwrapped.kind === "done") {
      const inner = unwrapLangChainSerializable(unwrapped.value);
      target.result = inner;
      target.status = isErrorPayload(inner) ? "error" : "ok";
    } else if (unwrapped.kind === "error") {
      target.result = unwrapLangChainSerializable(unwrapped.value);
      target.status = "error";
    }
  }
  g.absorbed = true;
}

function groupByCallId(events: ToolEvent[]): ToolCallGroup[] {
  const map = new Map<string, ToolCallGroup>();
  for (const ev of events) {
    let g = map.get(ev.id);
    if (!g) {
      g = { id: ev.id, name: ev.name, args: undefined, result: undefined, deadlineMs: DEFAULT_DEADLINE_MS, status: "running", readByAgent: false, absorbed: false, viaInvokeTool: false, steps: [] };
      map.set(ev.id, g);
    }
    applyEvent(g, ev);
  }

  const byAsyncKey = new Map<string, ToolCallGroup>();
  for (const g of map.values()) {
    const k = g.status === "async" ? readAsyncKey(g.result) : null;
    if (k) byAsyncKey.set(k, g);
  }
  for (const g of map.values()) {
    if (g.name === "tool_result_get") absorbReaper(g, byAsyncKey);
  }

  const groups = [...map.values()].filter((g) => !g.absorbed);
  annotateWorkflowAttempts(groups);
  return groups;
}

// Counts transitions into `checking` per step so auto-retried steps show "attempt N".
// Rejected updates (ok:false) changed nothing and are not counted.
function annotateWorkflowAttempts(groups: ToolCallGroup[]): void {
  const lastStatus = new Map<string, WorkflowChecklistStatus>();
  const attempts = new Map<string, Record<string, number>>();
  for (const group of groups) {
    if (group.name !== "workflow_progress") continue;
    if (coerceObject(unwrapLangChainSerializable(group.result))?.ok === false) continue;
    const view = workflowViewFor(group);
    if (!view) continue;
    const counts = { ...(attempts.get(view.workflow_id) ?? {}) };
    for (const item of view.items) {
      const key = `${view.workflow_id}:${item.id}`;
      if (item.status === "checking" && lastStatus.get(key) !== "checking") counts[item.id] = (counts[item.id] ?? 0) + 1;
      lastStatus.set(key, item.status);
    }
    attempts.set(view.workflow_id, counts);
    group.workflowAttempts = counts;
  }
}

type StatusBadge = { show: boolean; tone: "info" | "neutral" | "warning"; title: string; label: string };

function ToolCallBadges({ badges }: { badges: StatusBadge[] }) {
  return badges.filter((b) => b.show).map((b) => (
    <Badge key={b.label} tone={b.tone} className="uppercase tracking-wide" title={b.title}>{b.label}</Badge>
  ));
}

const SUMMARY_FADE = "linear-gradient(to right, black 0, black calc(100% - 28px), transparent 100%)";

function ToolCallCard({ group, startedAt }: { group: ToolCallGroup; startedAt: number }) {
  const [open, setOpen] = useState(false);
  const codexJobId = group.name === "codex_delegate" ? codexBackgroundJobId(group.result) : null;
  const { status: codexJob, cancel: cancelCodexJob } = useCodexDelegateJob(codexJobId);
  const displayedResult = codexJob ?? group.result;
  const effectiveArgs = hasVisibleArgs(group.args) ? group.args : argsFromResult(group.name, displayedResult);
  const delegateTranscript = delegateTranscriptFrom(group.name, effectiveArgs, displayedResult);
  const transcriptSteps = group.steps.length > 0 ? group.steps : delegateTranscript?.steps ?? stepsFromResult(displayedResult);
  const codexRunning = codexJob?.status === "running";
  return (
    <div className="min-w-0 max-w-full">
      <MetaRow fullWidth onClick={() => setOpen((v) => !v)} expanded={open} className="flex-wrap">
        <span className="flex min-w-0 flex-1 basis-40 items-center gap-1.5">
          <CollapseChevron open={open} size={9} className="text-fg-faint/70" />
          <ToolIcon toolName={group.name} />
          <span className="min-w-0 max-w-[50%] truncate font-medium text-fg-muted" title={group.name}>{group.name}</span>
          <span
            className="relative truncate text-fg-faint font-normal flex-1 min-w-0"
            title={argsSummaryTitle(group.name, effectiveArgs) || undefined}
            style={{ WebkitMaskImage: SUMMARY_FADE, maskImage: SUMMARY_FADE }}
          >
            {renderArgsSummary(group.name, effectiveArgs)}
          </span>
        </span>
        <span className="ml-auto flex max-w-full flex-wrap items-center gap-1.5">
          <ToolCallBadges badges={[
            { show: group.status === "async", tone: "info", title: "running in the background", label: "bg" },
            { show: codexRunning, tone: "info", title: "Codex job is updating live", label: "live" },
          ]} />
          {codexRunning && (
            <button
              type="button"
              onClick={(event) => { event.stopPropagation(); void cancelCodexJob(); }}
              className="control-tap shrink-0 text-fg-faint hover:text-rose-600 dark:hover:text-rose-300"
              title="Cancel Codex task"
              aria-label="Cancel Codex task"
            >
              <X size={12} />
            </button>
          )}
          <ToolCallBadges badges={[
            { show: group.readByAgent, tone: "neutral", title: "agent read the background result", label: "read" },
            { show: isToolResultRefEnvelope(group.result), tone: "info", title: "large result is shown as a preview with a file reference", label: "preview" },
            { show: !!delegateTranscript?.awaitingUserAnswers, tone: "warning", title: "Claude asked design questions and is waiting for the user", label: "asks" },
          ]} />
          <StatusIndicator status={group.status} deadlineMs={group.deadlineMs} startedAt={startedAt} stepCount={transcriptSteps.length} />
        </span>
      </MetaRow>
      {delegateTranscript ? <DelegateTurnCards {...delegateTranscript} steps={transcriptSteps} /> : <LiveTranscript steps={transcriptSteps} />}
      {open && (
        <div className="mt-0.5 min-w-0 rounded border border-border/40 bg-surface-2/30 px-2 py-1.5 space-y-1.5 text-[10px] [overflow-wrap:anywhere]">
          <WorkflowProgressDetails group={group} />
          {!hasWorkflowView(group) && <ToolCallDetails group={group} effectiveArgs={effectiveArgs} />}
        </div>
      )}
    </div>
  );
}

function ToolCallDetails({ group, effectiveArgs }: { group: ToolCallGroup; effectiveArgs: unknown }) {
  return (
    <>
      {hasVisibleArgs(group.args) ? (
        <DetailSection label="arguments" value={group.args} />
      ) : hasVisibleArgs(effectiveArgs) ? (
        <DetailSection label="arguments (inferred from result)" value={effectiveArgs} />
      ) : null}
      {!isInFlight(group.status) && (
        isToolResultRefEnvelope(group.result) ? (
          <ToolResultRefDetails value={group.result} />
        ) : (
          <DetailSection
            label={group.status === "error" ? "error" : "result"}
            value={group.result}
            tone={group.status === "error" ? "error" : "default"}
          />
        )
      )}
      {group.status === "async" && <DetailSection label="background handoff" value={group.result} />}
    </>
  );
}

function codexBackgroundJobId(result: unknown): string | null {
  const value = coerceObject(unwrapLangChainSerializable(result));
  return value?.status === "running" && typeof value.job_id === "string" ? value.job_id : null;
}

function useCodexDelegateJob(jobId: string | null) {
  const [status, setStatus] = useState<CodexDelegateJobStatus | null>(null);

  useEffect(() => {
    setStatus(null);
    if (!jobId) return;
    let cancelled = false;
    let timer: number | undefined;
    const poll = async () => {
      try {
        const next = await api.codexDelegates.get(jobId);
        if (cancelled) return;
        setStatus(next);
        if (next.status !== "running") return;
      } catch (error) {
        if (!cancelled) console.error("Codex job refresh failed", error);
      }
      if (!cancelled) timer = window.setTimeout(poll, 1_000);
    };
    void poll();
    return () => {
      cancelled = true;
      if (timer !== undefined) window.clearTimeout(timer);
    };
  }, [jobId]);

  const cancel = async () => {
    if (!jobId) return;
    setStatus(await api.codexDelegates.cancel(jobId));
  };

  return { status, cancel };
}

function ToolResultRefDetails({ value }: { value: unknown }) {
  const envelope = readToolResultRefEnvelope(value);
  if (!envelope) return <DetailSection label="result" value={value} />;
  const ref = coerceObject(envelope.result_ref);
  const refName = stringField(ref, "name");
  const uri = stringField(ref, "uri") ?? (refName ? `/api/v1/files/${encodeURIComponent(refName)}` : null);
  const mime = stringField(ref, "mimeType");
  return (
    <div className="min-w-0 rounded border border-sky-500/20 bg-sky-500/5 px-2 py-1.5">
      <div className="flex flex-wrap items-center gap-1.5">
        <Badge tone="info" bordered className="uppercase tracking-wide">preview</Badge>
        <span className="text-[11px] text-fg-muted">{formatBytes(envelope.bytes)} stored out of context</span>
        {typeof envelope.total_count === "number" && (
          <span className="text-[11px] text-fg-faint">{envelope.total_count} items total</span>
        )}
      </div>
      {refName && (
        <div className="mt-1 grid grid-cols-[auto_minmax(0,1fr)] gap-x-2 gap-y-0.5 text-[11px] font-mono text-fg-muted">
          <span className="text-fg-faint">ref</span>
          <span className="min-w-0 break-all">{refName}</span>
          {mime && (
            <>
              <span className="text-fg-faint">type</span>
              <span className="min-w-0 break-all">{mime}</span>
            </>
          )}
          {uri && (
            <>
              <span className="text-fg-faint">file</span>
              <a href={uri} target="_blank" rel="noreferrer noopener" className="min-w-0 break-all text-sky-500 hover:underline">
                {uri}
              </a>
            </>
          )}
        </div>
      )}
      <div className="mt-1.5">
        <DetailSection label="preview" value={envelope.preview} />
      </div>
    </div>
  );
}

function workflowViewFor(group: ToolCallGroup): WorkflowProgressView | null {
  if (group.name !== "workflow_progress") return null;
  const view = workflowProgressFrom(group.result) ?? workflowProgressPreviewFrom(group.args);
  const result = coerceObject(unwrapLangChainSerializable(group.result));
  const attempts = group.workflowAttempts;
  const withAttempts = view && attempts
    ? { ...view, items: view.items.map((item) => (attempts[item.id] ? { ...item, attempts: attempts[item.id] } : item)) }
    : view;
  if (withAttempts && result?.ok === false && typeof result.error === "string") {
    return { ...withAttempts, error: `Update rejected: ${result.error}` };
  }
  return withAttempts;
}

/** Workflow rows show only their work items; raw payloads stay visible when the call failed. */
function hasWorkflowView(group: ToolCallGroup): boolean {
  return group.status !== "error" && workflowViewFor(group) !== null;
}

function WorkflowProgressDetails({ group }: { group: ToolCallGroup }) {
  const retryStep = useWorkflowStepRetry();
  const workflow = workflowViewFor(group);
  if (!workflow) return null;
  const workflowId = workflow.workflow_id;
  return (
    <WorkflowChecklist
      compact
      eyebrow="workflow"
      title={workflowId.replace(/[_-]/g, " ")}
      phaseLabel={workflow.phase ?? "in progress"}
      summary={workflow.summary ?? ""}
      items={workflow.items}
      error={workflow.error}
      onRetryItem={retryStep ? (item) => retryStep({ workflowId, itemId: item.id, label: item.label }) : undefined}
    />
  );
}

interface WorkflowProgressView {
  workflow_id: string;
  phase: string | null;
  summary: string | null;
  error: string | null;
  items: WorkflowChecklistItemView[];
}

const WORKFLOW_STATUSES: ReadonlyArray<WorkflowChecklistStatus> = ["pending", "checking", "done", "needs_attention", "skipped"];

function workflowStatus(value: unknown, fallback: WorkflowChecklistStatus): WorkflowChecklistStatus {
  return WORKFLOW_STATUSES.includes(value as WorkflowChecklistStatus) ? value as WorkflowChecklistStatus : fallback;
}

function workflowProgressFrom(payload: unknown): WorkflowProgressView | null {
  const obj = coerceObject(unwrapLangChainSerializable(payload));
  if (!obj || typeof obj.workflow_id !== "string") return null;
  const state = coerceObject(obj.state);
  if (!state || !Array.isArray(state.checklist)) return null;
  return {
    workflow_id: obj.workflow_id,
    phase: stringField(state, "phase"),
    summary: stringField(state, "summary"),
    error: stringField(state, "error"),
    items: workflowItemsFrom(state.checklist),
  };
}

function workflowProgressPreviewFrom(payload: unknown): WorkflowProgressView | null {
  const obj = coerceObject(unwrapLangChainSerializable(payload));
  if (!obj || typeof obj.workflow_id !== "string") return null;
  const itemId = stringField(obj, "item_id");
  const items = workflowItemsFrom(obj.items);
  return {
    workflow_id: obj.workflow_id,
    phase: stringField(obj, "phase"),
    summary: stringField(obj, "detail"),
    error: stringField(obj, "needs_attention_reason"),
    items: items.length > 0 ? items : itemId ? [{ id: itemId, label: itemId.replace(/-/g, " "), status: workflowStatus(obj.status, "checking") }] : [],
  };
}

function workflowItemsFrom(value: unknown): WorkflowChecklistItemView[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((raw) => {
    const item = coerceObject(raw);
    if (!item || typeof item.id !== "string" || typeof item.label !== "string") return [];
    return [{
      id: item.id,
      label: item.label,
      status: workflowStatus(item.status, "pending"),
      input: stringField(item, "input") ?? undefined,
      output: stringField(item, "output") ?? undefined,
      validation: stringField(item, "validation") ?? undefined,
      validation_evidence: stringField(item, "validation_evidence") ?? undefined,
    }];
  });
}

// Step markers from extractSteps in lib/tools/delegation/claude-delegate.ts ("✓ ", "✗ ", "→ ");
// the wire format stays a plain string so any tool can adopt it.
type StepKind = "text" | "call" | "result" | "error";

const STEP_PREFIXES: ReadonlyArray<readonly [string, StepKind]> = [["✓ ", "result"], ["✗ ", "error"], ["→ ", "call"]];

function classifyStep(step: string): { kind: StepKind; body: string } {
  const match = STEP_PREFIXES.find(([prefix]) => step.startsWith(prefix));
  return match ? { kind: match[1], body: step.slice(2) } : { kind: "text", body: step };
}

function StepIcon({ kind }: { kind: StepKind }) {
  if (kind === "result") return <Check size={9} strokeWidth={3} className="shrink-0 text-emerald-500/80" aria-hidden />;
  if (kind === "error") return <X size={9} strokeWidth={3} className="shrink-0 text-rose-500/80" aria-hidden />;
  if (kind === "call") return <ChevronRight size={9} className="shrink-0 text-sky-500/70" aria-hidden />;
  return <span className="shrink-0 w-1.5 h-1.5 rounded-full bg-fg-faint/50" aria-hidden />;
}

function StepRow({ step }: { step: string }) {
  const { kind, body } = classifyStep(step);
  return (
    <div className="flex items-baseline gap-1.5 min-w-0 text-[10px] leading-[1.5]" title={body}>
      <StepIcon kind={kind} />
      <span className={`truncate min-w-0 ${kind === "error" ? "text-rose-600 dark:text-rose-300/90" : "text-fg-faint"}`}>
        <LinkifiedText text={body} />
      </span>
    </div>
  );
}

// ADR-0073 — the live transcript sits under the call header, capped and auto-scrolling.
const TRANSCRIPT_COLLAPSED_MAX_PX = 112; // ~7 rows
const TRANSCRIPT_EXPANDED_MAX_PX = 320;

function StepList({ steps }: { steps: string[] }) {
  const [expanded, setExpanded] = useState(false);
  const [overflowing, setOverflowing] = useState(false);
  const scrollRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    el.scrollTop = el.scrollHeight;
    setOverflowing(el.scrollHeight > el.clientHeight);
  }, [steps.length, expanded]);

  if (steps.length === 0) return null;
  return (
    <div className="min-w-0">
      <div
        ref={scrollRef}
        className="flex flex-col gap-0.5 overflow-y-auto rounded border border-border/30 bg-surface-2/20 px-1.5 py-1 transition-[max-height] duration-150 ease-out"
        style={{ maxHeight: expanded ? TRANSCRIPT_EXPANDED_MAX_PX : TRANSCRIPT_COLLAPSED_MAX_PX }}
      >
        {steps.map((s, i) => <StepRow key={i} step={s} />)}
      </div>
      {overflowing && (
        <button onClick={() => setExpanded((v) => !v)} className="mt-0.5 text-[9px] uppercase tracking-wide text-fg-faint hover:text-fg-muted">
          {expanded ? "show less" : "read more"}
        </button>
      )}
    </div>
  );
}

function LiveTranscript({ steps }: { steps: string[] }) {
  if (steps.length === 0) return null;
  return (
    <div className="pl-[22px] -mt-0.5 min-w-0">
      <StepList steps={steps} />
    </div>
  );
}

function LinkifiedParagraph({ text }: { text: string }) {
  return <p className="text-[11px] leading-[1.45] whitespace-pre-wrap break-words"><LinkifiedText text={text} /></p>;
}

function delegateSections({ parentMessage, provider, steps, designQuestions, resultText, launch }: DelegateTranscript) {
  const asked: TurnSection[] = [];
  if (parentMessage) asked.push({ label: "Task", defaultOpen: true, content: <LinkifiedParagraph text={parentMessage} /> });
  if (launch) {
    asked.push({ label: "Started", defaultOpen: true, content: <span className="text-[11px]"><LinkifiedText text={formatClaudeLaunchSummary(launch)} /></span> });
  }
  const reply: TurnSection[] = [];
  if (steps.length > 0) reply.push({ label: "Steps", defaultOpen: true, hint: `${steps.length}`, content: <StepList steps={steps} /> });
  if (designQuestions.length > 0) {
    reply.push({
      label: `${provider} questions`,
      defaultOpen: true,
      content: (
        <ol className="list-decimal list-inside space-y-0.5 text-[11px] leading-[1.45]">
          {designQuestions.map((q, i) => (
            <li key={i} className="break-words whitespace-pre-wrap"><LinkifiedText text={q} /></li>
          ))}
        </ol>
      ),
    });
  } else if (resultText) {
    reply.push({ label: "Result", defaultOpen: true, content: <LinkifiedParagraph text={resultText} /> });
  }
  return { asked, reply };
}

function DelegateTurnCards(transcript: DelegateTranscript) {
  const { parentMessage, provider, steps, awaitingUserAnswers, resultText } = transcript;
  if (!parentMessage && steps.length === 0 && !resultText) return null;
  const { asked, reply } = delegateSections(transcript);
  const replyChip = awaitingUserAnswers ? (
    <span className="px-1.5 py-0.5 rounded-full bg-amber-500/15 text-amber-700 dark:text-amber-300 text-[9.5px] uppercase tracking-wide shrink-0">
      awaiting answer
    </span>
  ) : null;
  return (
    <div className="pl-[22px] -mt-0.5 min-w-0 flex flex-col gap-1.5">
      {asked.length > 0 && <StructuredTurnCard categoryKey={null} Icon={Bot} title={`Asked ${provider}`} sections={asked} accent={true} />}
      {reply.length > 0 && <StructuredTurnCard categoryKey={null} Icon={Bot} title={`${provider} replied`} chips={replyChip} sections={reply} accent={false} />}
    </div>
  );
}

function StatusIndicator({ status, deadlineMs, startedAt, stepCount }: {
  status: ToolCallGroup["status"];
  deadlineMs: number;
  startedAt: number;
  stepCount: number;
}) {
  if (status === "ok" || status === "error") {
    const ok = status === "ok";
    const Icon = ok ? Check : X;
    return (
      <span
        className={`shrink-0 inline-flex items-center justify-center w-4 h-4 rounded-full ${ok ? "bg-emerald-500/15 text-emerald-600 dark:text-emerald-400" : "bg-rose-500/15 text-rose-600 dark:text-rose-400"}`}
        aria-label={ok ? "succeeded" : "failed"}
      >
        <Icon size={11} strokeWidth={3} />
      </span>
    );
  }
  // ADR-0073 — reporting calls are idle-reset, so a deadline bar would mislead; show the step count.
  if (stepCount > 0) return <LiveStepIndicator stepCount={stepCount} />;
  return <ProgressBar deadlineMs={deadlineMs} startedAt={startedAt} />;
}

function ProgressBar({ deadlineMs, startedAt }: { deadlineMs: number; startedAt: number }) {
  const fillRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    if (typeof requestAnimationFrame === "undefined") return;
    let raf = 0;
    const denom = Math.max(1, deadlineMs);
    const tick = () => {
      const node = fillRef.current;
      if (node) {
        // sqrt curve: short calls show visible movement, the bar still pins at 100% on budget.
        const linear = Math.min(1, Math.max(0, Date.now() - startedAt) / denom);
        node.style.width = `${(Math.sqrt(linear) * 100).toFixed(2)}%`;
        if (linear >= 1) return;
      }
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => {
      if (raf) cancelAnimationFrame(raf);
    };
  }, [deadlineMs, startedAt]);
  return (
    <span
      className="shrink-0 w-16 h-1 rounded-full bg-surface-3 overflow-hidden"
      role="progressbar"
      aria-label={`tool running, budget ${Math.round(deadlineMs / 1000)}s`}
    >
      <div ref={fillRef} className="h-full bg-sky-500/80 transition-[width] duration-75 ease-linear" style={{ width: "0%" }} />
    </span>
  );
}

function LiveStepIndicator({ stepCount }: { stepCount: number }) {
  return (
    <span
      className="shrink-0 inline-flex items-center gap-1 text-[10px] text-fg-faint tabular-nums"
      aria-label={`${stepCount} step${stepCount === 1 ? "" : "s"} so far`}
    >
      <span className="w-1.5 h-1.5 rounded-full bg-sky-500/80 animate-pulse" aria-hidden />
      {stepCount}
    </span>
  );
}

function KvGrid({ entries, className }: { entries: Array<[string, unknown]>; className?: string }) {
  return (
    <dl className={`grid grid-cols-[fit-content(35%)_minmax(0,1fr)] gap-x-2 gap-y-0.5${className ? ` ${className}` : ""}`}>
      {entries.map(([k, v]) => (
        <div key={k} className="contents">
          <dt className="min-w-0 text-fg-faint">{k}</dt>
          <dd className="min-w-0 whitespace-pre-wrap [overflow-wrap:anywhere]">{renderKvValue(v)}</dd>
        </div>
      ))}
    </dl>
  );
}

function DetailSection({ label, value, tone = "default" }: { label: string; value: unknown; tone?: "default" | "error" }) {
  const toneClass = tone === "error" ? "text-rose-700 dark:text-rose-300/90" : "text-fg-muted";
  const kvEntries = visibleEntries(value);
  return (
    <div className="min-w-0">
      <div className="text-[10px] uppercase tracking-wide text-fg-faint mb-0.5">{label}</div>
      {kvEntries.length > 0 ? (
        <KvGrid entries={kvEntries} className={`text-[11px] font-mono ${toneClass}`} />
      ) : (
        <pre className={`text-[11px] font-mono whitespace-pre-wrap [overflow-wrap:anywhere] max-w-full ${toneClass}`}>
          <LinkifiedText text={formatPayload(value)} />
        </pre>
      )}
    </div>
  );
}

function visibleEntries(value: unknown): Array<[string, unknown]> {
  const obj = coerceObject(value);
  return obj ? Object.entries(obj).filter(([k]) => !HIDDEN_ARG_KEYS.has(k)) : [];
}

const URL_RE = /^https?:\/\/[^\s]+$/i;

function linkifyString(value: string): ReactNode | null {
  if (URL_RE.test(value)) {
    return <a href={value} target="_blank" rel="noreferrer noopener" className="text-sky-500 hover:underline break-all">{value}</a>;
  }
  if (isLocalFilePath(value)) {
    return <LocalFileAction href={value} className="text-sky-500 break-all">{value}</LocalFileAction>;
  }
  return null;
}

function SearchResultList({ items }: { items: Array<{ title?: unknown; url: unknown; snippet?: unknown }> }) {
  return (
    <ol className="space-y-1 list-decimal list-inside marker:text-fg-faint">
      {items.map((it, i) => {
        const title = typeof it.title === "string" && it.title.trim().length > 0 ? it.title : String(it.url);
        const snippet = typeof it.snippet === "string" ? it.snippet.trim() : "";
        return (
          <li key={i} className="min-w-0">
            {typeof it.url === "string" ? (
              <a href={it.url} target="_blank" rel="noreferrer noopener" className="text-sky-500 hover:underline break-words">{title}</a>
            ) : (
              <span>{title}</span>
            )}
            {snippet && <div className="text-fg-faint break-words whitespace-pre-wrap">{snippet}</div>}
          </li>
        );
      })}
    </ol>
  );
}

function renderKvArray(v: unknown[]): ReactNode {
  if (v.length === 0) return <span className="text-fg-faint">[]</span>;
  if (v.every(isSearchResultLike)) return <SearchResultList items={v as Array<{ url: unknown }>} />;
  // Primitive arrays join inline, except reference lists, which stay individually openable.
  if (v.every((it) => it == null || typeof it !== "object")) {
    if (v.every((it): it is string => typeof it === "string" && linkifyString(it) !== null)) {
      return (
        <ul className="space-y-0.5">
          {v.map((it, i) => <li key={i} className="min-w-0">{linkifyString(it as string)}</li>)}
        </ul>
      );
    }
    return v.map((it) => String(it)).join(", ");
  }
  return (
    <ol className="space-y-1 list-decimal list-inside marker:text-fg-faint">
      {v.map((it, i) => <li key={i} className="min-w-0">{renderKvValue(it)}</li>)}
    </ol>
  );
}

function renderKvValue(v: unknown): ReactNode {
  if (v == null) return <span className="text-fg-faint">{String(v)}</span>;
  if (typeof v === "string") return linkifyString(v) ?? v;
  if (typeof v === "number" || typeof v === "boolean") return String(v);
  if (Array.isArray(v)) return renderKvArray(v);
  if (coerceObject(v)) {
    const entries = visibleEntries(v);
    if (entries.length === 0) return <span className="text-fg-faint">{"{}"}</span>;
    return <KvGrid entries={entries} />;
  }
  return formatPayload(v);
}

function isSearchResultLike(item: unknown): boolean {
  if (!item || typeof item !== "object") return false;
  const o = item as Record<string, unknown>;
  return typeof o.url === "string" && (typeof o.title === "string" || typeof o.name === "string");
}

const SHELL_TOOL_NAMES = new Set(["local_exec", "terminal"]);
// Well-known primary arguments, rendered as the bare value in card summaries.
const PRIMARY_ARG_KEYS = ["query", "q", "url", "path", "text", "title", "key"];
// Arguments tools echo in their result, used when the stream dropped the call args.
const ECHOED_ARG_KEYS = ["query", "q", "url", "command", "path", "text"];

function argsFromResult(toolName: string, result: unknown): Record<string, unknown> | null {
  const obj = coerceObject(result);
  if (!obj) return null;
  const out: Record<string, unknown> = {};
  for (const key of ECHOED_ARG_KEYS) {
    const v = obj[key];
    if ((typeof v === "string" && v.length > 0) || typeof v === "number") out[key] = v;
  }
  if (SHELL_TOOL_NAMES.has(toolName) && !out.command) {
    const cwd = obj.cwd;
    if (typeof cwd === "string" && cwd.length > 0) out.cwd = cwd;
  }
  return Object.keys(out).length > 0 ? out : null;
}

function transcriptOf(result: unknown) {
  const resultObj = coerceObject(result);
  const nestedResult = coerceObject(resultObj?.result);
  return { resultObj, nestedResult, transcript: coerceObject(nestedResult?.transcript) ?? coerceObject(resultObj?.transcript) };
}

function stepsFromResult(result: unknown): string[] {
  const { resultObj, transcript } = transcriptOf(result);
  if (!resultObj) return [];
  const steps = transcript?.claude_steps ?? transcript?.steps ?? resultObj.steps;
  if (!Array.isArray(steps)) return [];
  return steps.filter((step): step is string => typeof step === "string" && step.length > 0);
}

type DelegateTranscript = {
  parentMessage?: string;
  provider: string;
  steps: string[];
  designQuestions: string[];
  awaitingUserAnswers: boolean;
  launch: Record<string, unknown> | null;
  resultText?: string;
};

const DELEGATE_TOOLS = new Set(["claude_delegate", "claude_delegate_status", "codex_delegate", "codex_delegate_status"]);

function delegateTranscriptFrom(toolName: string, args: unknown, result: unknown): DelegateTranscript | null {
  if (!DELEGATE_TOOLS.has(toolName)) return null;
  const { resultObj, nestedResult, transcript } = transcriptOf(result);
  const designQuestions = Array.isArray(transcript?.design_questions)
    ? transcript.design_questions.filter((q): q is string => typeof q === "string" && q.length > 0)
    : [];
  return {
    provider: stringField(transcript, "provider") ?? (toolName.startsWith("codex_") ? "Codex" : "Claude"),
    parentMessage: stringField(transcript, "parent_message") ?? stringField(coerceObject(args), "task") ?? undefined,
    steps: stepsFromResult(result),
    designQuestions,
    awaitingUserAnswers: transcript?.awaiting_user_answers === true || resultObj?.awaiting_answers === true || nestedResult?.awaiting_answers === true,
    launch: coerceObject(transcript?.launch) ?? coerceObject(nestedResult?.launch) ?? coerceObject(resultObj?.launch),
    resultText: stringField(resultObj, "result") ?? stringField(nestedResult, "result") ?? undefined,
  };
}

const LAUNCH_FIELDS = ["model", "profile", "tools", "sandbox"];

function formatClaudeLaunchSummary(launch: Record<string, unknown>): string {
  const parts: string[] = [];
  for (const key of LAUNCH_FIELDS) {
    const value = launch[key];
    if (typeof value === "string" && value) parts.push(`${key} ${value}`);
  }
  if (typeof launch.permission_mode_used === "string") parts.push(`permission ${launch.permission_mode_used}`);
  if (typeof launch.timeout_seconds === "number") parts.push(`${launch.timeout_seconds}s timeout`);
  if (launch.background === true) parts.push("background");
  if (launch.sync_memory === false) parts.push("memory sync off");
  else if (typeof launch.sync_memory === "string") parts.push(`memory ${launch.sync_memory}`);
  return parts.length > 0 ? parts.join(" · ") : "default launch profile";
}

function sortedArgEntries(record: Record<string, unknown>): Array<[string, unknown]> {
  return Object.entries(record)
    .filter(([k]) => !HIDDEN_ARG_KEYS.has(k))
    .sort(([a], [b]) => primaryRank(a) - primaryRank(b));
}

function shellCommand(toolName: string, args: unknown): string | null {
  const command = SHELL_TOOL_NAMES.has(toolName) ? (args as Record<string, unknown>).command : null;
  return typeof command === "string" ? command : null;
}

function renderArgsSummary(toolName: string, args: unknown): ReactNode {
  if (args == null) return null;
  if (typeof args === "string") return <span className="italic">{truncate(args.replace(/\s+/g, " "), 80)}</span>;
  if (typeof args !== "object") return <span>{truncate(String(args), 80)}</span>;
  const command = shellCommand(toolName, args);
  if (command !== null) {
    return (
      <span className="font-mono text-fg-muted">
        <span className="text-fg-faint">$</span>{" "}
        {truncate(command.replace(/\s+/g, " "), 78)}
      </span>
    );
  }
  const entries = sortedArgEntries(args as Record<string, unknown>);
  if (entries.length === 0) return null;
  const [[primaryKey, primaryValue], ...rest] = entries;
  const primaryNode = primaryRank(primaryKey) < PRIMARY_ARG_KEYS.length
    ? renderPrimaryValue(primaryKey, primaryValue)
    : <span className="font-mono">{primaryKey}={formatScalar(primaryValue)}</span>;
  return (
    <span className="inline-flex items-baseline gap-1.5 min-w-0 max-w-full">
      <span className="truncate min-w-0">{primaryNode}</span>
      {rest.length > 0 && (
        <span className="shrink-0 text-fg-faint/70 font-mono">
          {rest.map(([k, v], i) => (
            <span key={k}>
              {i > 0 ? " " : " · "}
              {k}={formatScalar(v)}
            </span>
          ))}
        </span>
      )}
    </span>
  );
}

function renderPrimaryValue(key: string, value: unknown): ReactNode {
  if (typeof value !== "string") return <span className="font-mono">{formatScalar(value)}</span>;
  const s = value.replace(/\s+/g, " ").trim();
  if (key === "url" && URL_RE.test(s)) return <span className="font-mono">{truncate(s.replace(/^https?:\/\//i, ""), 78)}</span>;
  if (key === "path") return <span className="font-mono">{truncate(s, 78)}</span>;
  if (key === "key") return <span className="font-mono">{truncate(s, 32)}</span>;
  return <span className="italic">{truncate(s, 78)}</span>;
}

function argsSummaryTitle(toolName: string, args: unknown): string {
  if (args == null) return "";
  if (typeof args === "string") return args;
  if (typeof args !== "object") return String(args);
  const command = shellCommand(toolName, args);
  if (command !== null) return `$ ${command}`;
  return sortedArgEntries(args as Record<string, unknown>).map(([k, v]) => `${k}=${formatScalar(v)}`).join(" ");
}

function primaryRank(key: string): number {
  const idx = PRIMARY_ARG_KEYS.indexOf(key);
  return idx === -1 ? PRIMARY_ARG_KEYS.length : idx;
}

function hasVisibleArgs(args: unknown): boolean {
  if (args == null) return false;
  if (typeof args === "string") return args.trim().length > 0;
  if (typeof args !== "object") return true;
  return Object.keys(args).some((k) => !HIDDEN_ARG_KEYS.has(k));
}

function formatScalar(v: unknown): string {
  if (v == null) return String(v);
  if (typeof v === "string") {
    const s = v.replace(/\s+/g, " ");
    return s.length > 40 ? `"${s.slice(0, 40)}…"` : `"${s}"`;
  }
  if (typeof v === "number" || typeof v === "boolean") return String(v);
  try {
    return truncate(JSON.stringify(v), 40);
  } catch {
    return "…";
  }
}

function formatPayload(payload: unknown): string {
  if (payload == null) return String(payload);
  if (typeof payload === "string") return payload;
  try {
    return JSON.stringify(payload, null, 2);
  } catch {
    return String(payload);
  }
}

function truncate(s: string, max: number): string {
  return s.length > max ? `${s.slice(0, max)}…` : s;
}

function stringField(value: unknown, key: string): string | null {
  if (!value || typeof value !== "object") return null;
  const v = (value as Record<string, unknown>)[key];
  return typeof v === "string" ? v : null;
}

function readDeadlineMs(args: unknown): number | null {
  if (!args || typeof args !== "object") return null;
  const raw = (args as Record<string, unknown>).deadline_ms;
  return typeof raw === "number" && raw > 0 && Number.isFinite(raw) ? raw : null;
}

// `invoke_tool` (lib/tools/system/invoke-tool.ts) names its target in `name` with args in
// `args_json` (or the deprecated `args`).
function readInvokeToolTarget(args: unknown): { name: string; args: unknown } | null {
  const obj = coerceObject(args);
  if (!obj) return null;
  const name = typeof obj.name === "string" ? obj.name.trim() : "";
  if (!name) return null;
  const structured = coerceObject(obj.args);
  if (structured && Object.keys(structured).length > 0) return { name, args: structured };
  const fromJson = typeof obj.args_json === "string" ? coerceObject(obj.args_json) : null;
  return { name, args: fromJson ?? structured ?? {} };
}

// Peels the dispatcher's `{ ok, tool, status, result }` success envelope; failures keep it.
function unwrapInvokeToolResult(payload: unknown): unknown {
  const obj = coerceObject(payload);
  if (!obj || obj.ok !== true || typeof obj.tool !== "string" || !("result" in obj)) return payload;
  return obj.result;
}

function isErrorPayload(payload: unknown): boolean {
  if (typeof payload === "string") {
    if (/^\s*{/.test(payload)) {
      try {
        return isErrorPayload(JSON.parse(payload));
      } catch {
        // fall through to substring check
      }
    }
    return /\b(error|failed|exception)\b/i.test(payload);
  }
  if (payload && typeof payload === "object") {
    const p = payload as Record<string, unknown>;
    if (p.ok === false) return true;
    if (typeof p.error === "string" || typeof p.error_code === "string") return true;
  }
  return false;
}

// Wallclock async-run handoff `{ ok: true, async: true, key, tool }`; the real work is still running.
function isAsyncHandoffPayload(payload: unknown): boolean {
  const obj = coerceObject(payload);
  return !!obj && obj.ok === true && obj.async === true && typeof obj.key === "string";
}

function isToolResultRefEnvelope(payload: unknown): boolean {
  return readToolResultRefEnvelope(payload) !== null;
}

function readToolResultRefEnvelope(payload: unknown): Record<string, unknown> | null {
  const obj = coerceObject(payload);
  if (!obj || obj.ok !== true || obj.truncated !== true || typeof obj.bytes !== "number") return null;
  return stringField(coerceObject(obj.result_ref), "name") !== null ? obj : null;
}

function formatBytes(bytes: unknown): string {
  if (typeof bytes !== "number" || !Number.isFinite(bytes) || bytes < 0) return "unknown size";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round((bytes / 1024) * 10) / 10} KB`;
  return `${Math.round((bytes / (1024 * 1024)) * 10) / 10} MB`;
}

function readAsyncKey(payload: unknown): string | null {
  const obj = coerceObject(payload);
  return obj && typeof obj.key === "string" && obj.async === true ? obj.key : null;
}

// `tool_result_get` returns `{ ok, status: 'pending'|'done'|'error'|'unknown', result?, error? }`.
function unwrapReaperResult(payload: unknown): { kind: "done" | "error" | "pending" | "unknown"; value: unknown } {
  const obj = coerceObject(payload);
  if (!obj) return { kind: "unknown", value: payload };
  if (obj.status === "done") return { kind: "done", value: "result" in obj ? obj.result : obj };
  if (obj.status === "error") return { kind: "error", value: "error" in obj ? obj.error : obj };
  return { kind: obj.status === "pending" ? "pending" : "unknown", value: obj };
}

function coerceObject(payload: unknown): Record<string, unknown> | null {
  if (payload && typeof payload === "object") return payload as Record<string, unknown>;
  if (typeof payload === "string" && /^\s*{/.test(payload)) {
    try {
      const parsed = JSON.parse(payload);
      return parsed && typeof parsed === "object" ? parsed as Record<string, unknown> : null;
    } catch {
      return null;
    }
  }
  return null;
}

// Persisted events arrive in LangChain's Serializable wrapper
// (`{ lc: 1, type: "constructor", id, kwargs: { content | args | tool_input } }`), sometimes
// double-stringified by the async store. Peel string and wrapper layers recursively.
function unwrapLangChainSerializable(payload: unknown, depth = 0): unknown {
  if (depth > 6) return payload; // safety bound
  if (typeof payload === "string") {
    const trimmed = payload.trim();
    if (trimmed.startsWith("{") || trimmed.startsWith("[") || trimmed.startsWith("\"")) {
      try {
        const parsed = JSON.parse(trimmed);
        if (parsed !== payload) return unwrapLangChainSerializable(parsed, depth + 1);
      } catch {
        // not JSON — return as-is below
      }
    }
    return payload;
  }

  const obj = coerceObject(payload);
  if (!obj) return payload;
  const kwargs = obj.lc === 1 && obj.type === "constructor" && Array.isArray(obj.id) ? coerceObject(obj.kwargs) : null;
  if (!kwargs) return obj;
  if ("content" in kwargs) {
    // `status: "error"` on the wrapper marks the content as an error message.
    if (kwargs.status === "error" && typeof kwargs.content === "string") return { ok: false, error: kwargs.content };
    return unwrapLangChainSerializable(kwargs.content, depth + 1);
  }
  if ("args" in kwargs) return unwrapLangChainSerializable(kwargs.args, depth + 1);
  if ("tool_input" in kwargs) return unwrapLangChainSerializable(kwargs.tool_input, depth + 1);
  return obj;
}
