"use client";

import { Plus } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState, type Dispatch, type SetStateAction } from "react";
import type {
  AgentConfig,
  SSEEventType,
  VersionAdoptionAction,
  VersionAdoptionChecklistStatus,
  VersionAdoptionPhase,
  VersionAdoptionState,
} from "@/api/types";
import { api, submitRun, subscribeRun } from "@/api/client";
import { Logo } from "@/components/ui/Logo";
import { VersionTag } from "@/components/ui/VersionTag";
import { PoweredBy } from "@/components/ui/PoweredBy";
import { WorkflowChecklist } from "@/components/ui/WorkflowChecklist";
import { agentGradient as gradientFor } from "@/components/ui/agentGradient";

const PROGRESS_PHASES = new Set<unknown>(["impact_radius", "adoption", "complete"]);
const CHECKLIST_STATUSES = new Set<unknown>(["pending", "checking", "done", "needs_attention", "skipped"]);
const RUN_FILTERS = { filters: { include_tools: true, include_thinking: false } };

function safeJson(text: string): unknown {
  try { return JSON.parse(text) as unknown; } catch { return null; }
}

function workflowAdoptionState(result: unknown): VersionAdoptionState | null {
  const parsed = typeof result === "string" ? safeJson(result) : result;
  if (!parsed || typeof parsed !== "object") return null;
  const payload = parsed as { ok?: unknown; workflow_id?: unknown; state?: unknown };
  if (payload.ok !== true || payload.workflow_id !== "version_adoption") return null;
  const state = payload.state;
  if (!state || typeof state !== "object") return null;
  const maybe = state as Partial<VersionAdoptionState>;
  if (typeof maybe.current_version !== "string" || !Array.isArray(maybe.checklist)) return null;
  return maybe as VersionAdoptionState;
}

function applyWorkflowProgressPreview(state: VersionAdoptionState, args: unknown): VersionAdoptionState {
  if (!args || typeof args !== "object") return state;
  const input = args as { workflow_id?: unknown; phase?: unknown; item_id?: unknown; status?: unknown };
  if (input.workflow_id !== "version_adoption") return state;
  const phase = PROGRESS_PHASES.has(input.phase) ? input.phase as VersionAdoptionPhase : state.phase;
  const status = CHECKLIST_STATUSES.has(input.status) ? input.status as VersionAdoptionChecklistStatus : null;
  const itemId = typeof input.item_id === "string" ? input.item_id : null;
  const checklist = itemId && status
    ? state.checklist.map((item) => item.id === itemId ? { ...item, status } : item)
    : state.checklist;
  return { ...state, phase, checklist };
}

interface Props {
  agents: AgentConfig[];
  agentsLoaded: boolean;
  activeAgentId: string | null;
  preferredThreadId?: string | null;
  onPickAgent: (agentId: string, threadId?: string) => void;
  onCreateAgent: () => void;
  agentsError?: string | null;
  onRetryAgents?: () => void;
  // Boot picker is a chat-tab gate; suppress on non-chat tabs so it doesn't overlay them.
  suppressed?: boolean;
}

type Phase = "loading" | "pick" | "opening";

// First screen: `loading` (startup checklist) → `pick` (default tile + up to 3 recent agents)
// → `opening` (picked agent's tile, fades out once chat data is warm). The header is hidden meanwhile.
export function BootScreen({ agents, agentsLoaded, activeAgentId, preferredThreadId, onPickAgent, onCreateAgent, agentsError = null, onRetryAgents, suppressed }: Props) {
  const { pickedId, dismissing, done, steps, handlePick } = useBootSelection({ agentsLoaded, activeAgentId, preferredThreadId, onPickAgent });
  const defaultAgent = useMemo(() => agents.find((a) => a.is_default) ?? null, [agents]);
  const recentAgents = useMemo(() => agents.filter((a) => !a.is_default).slice(0, 3), [agents]);
  const adoptionControls = useBootAdoption(agentsLoaded, defaultAgent, handlePick);

  // Prefer the explicitly-picked agent so a click animates that icon even if active state changes.
  const focusAgent = useMemo(() => {
    const id = pickedId ?? activeAgentId;
    return id ? agents.find((a) => a.id === id) ?? null : null;
  }, [pickedId, activeAgentId, agents]);

  useEffect(() => {
    if (!agentsLoaded || suppressed) return;
    void api.agents.recentReplies().catch(() => { });
  }, [agentsLoaded, suppressed]);

  if (done || suppressed) return null;

  const phase: Phase = !agentsLoaded ? "loading" : activeAgentId || pickedId ? "opening" : "pick";
  const activeStepKey = steps.find((step) => step.status === "active")?.key
    ?? steps.find((step) => step.status === "pending")?.key;
  const activeStepLabel = steps.find((step) => step.key === activeStepKey)?.label;
  const statusText =
    phase === "loading"
      ? activeStepLabel ?? "Loading your agents"
      : phase === "opening"
        ? activeStepLabel ?? `Opening ${focusAgent?.name ?? "agent"}`
        : agents.length === 0 && agentsError
          ? "Could not load your agents"
          : "Choose an agent to begin";
  const adoption = { ...adoptionControls, ...bootPickerState(focusAgent, defaultAgent, phase, adoptionControls.adoption) };

  return (
    <div
      data-testid="boot-screen"
      role="status"
      aria-live="polite"
      aria-hidden={dismissing}
      className={[
        "fixed inset-0 z-[70]",
        "bg-surface text-fg",
        "transition-opacity duration-500 ease-out motion-reduce:transition-none",
        dismissing ? "opacity-0 pointer-events-none" : "opacity-100",
      ].join(" ")}
      style={{
        backgroundImage: "radial-gradient(ellipse at center, color-mix(in srgb, var(--color-accent) 5%, var(--color-surface)) 0%, var(--color-surface) 68%)",
        paddingTop: "env(safe-area-inset-top)",
        paddingBottom: "env(safe-area-inset-bottom)",
        paddingLeft: "env(safe-area-inset-left)",
        paddingRight: "env(safe-area-inset-right)",
      }}
    >
      {/* Fixed rows (logo, headline, tile slot, recent slot) so nothing reflows as the phase changes. */}
      <div className="boot-screen-stack absolute inset-0 flex flex-col items-center justify-center gap-6 lg:gap-8">
        <Logo className="boot-screen-logo h-16 w-auto" />
        <p className={`inline-flex items-center justify-center font-serif text-base tracking-normal text-fg-muted min-h-[1.5rem] text-center px-6 ${phase !== "pick" ? "animate-pulse motion-reduce:animate-none" : ""}`}>
          {statusText}
        </p>
        <BootAgentTile phase={phase} adoption={adoption} handlePick={handlePick} />
        <BootAgentChoices
          phase={phase}
          recentAgents={recentAgents}
          defaultAgent={defaultAgent}
          adoption={adoption}
          handlePick={handlePick}
          onCreateAgent={onCreateAgent}
          agentsError={agentsError}
          onRetryAgents={onRetryAgents}
        />
      </div>
      <div
        className="absolute inset-x-0 bottom-0 flex items-center justify-center gap-2"
        style={{ paddingBottom: "calc(env(safe-area-inset-bottom) + 0.75rem)" }}
      >
        <VersionTag />
        <PoweredBy />
      </div>
    </div>
  );
}

type StepStatus = "pending" | "active" | "done";
type Step = { key: string; label: string; status: StepStatus };
type MarkStep = (key: string, status: StepStatus) => void;

const STEP_LABELS = [
  ["agents", "Loading your agents"],
  ["profile", "Setting up your profile"],
  ["agent", "Getting your agent ready"],
  ["thread", "Preparing your conversation"],
  ["messages", "Loading recent messages"],
] as const;

function initialSteps(agentsLoaded: boolean, opening: boolean): Step[] {
  return STEP_LABELS.map(([key, label]) => {
    if (key === "agents") return { key, label, status: agentsLoaded ? "done" : "active" };
    return { key, label, status: opening && key !== "messages" ? "active" : "pending" };
  });
}

function warmRead(read: Promise<unknown>, label: string, onSettled: () => void) {
  return read
    .catch((error: unknown) => console.error(`startup ${label} warmup failed`, error))
    .finally(onSettled);
}

// Starts the recent-message read once the thread is known; ChatView's loader covers the rest.
async function warmConversation(id: string, preferredThreadId: string | null | undefined, markStep: MarkStep, isCancelled: () => boolean) {
  let threadId: string | null = null;
  try {
    if (preferredThreadId) {
      try {
        const preferred = await api.threads.metadata(preferredThreadId);
        if (preferred.agent_id === id) threadId = preferredThreadId;
      } catch (error) {
        console.error("startup selected conversation warmup failed", error);
      }
    }
    if (!threadId) threadId = (await api.agents.getThread(id, { startup: true })).thread_id;
    if (isCancelled() || !threadId) return;
    markStep("thread", "done");
    markStep("messages", "active");
  } catch (error) {
    // Non-fatal: ChatView surfaces conversation errors with its own retry path.
    console.error("startup conversation warmup failed", error);
  } finally {
    if (!isCancelled()) markStep("thread", "done");
  }
  if (!isCancelled() && threadId) {
    void warmRead(api.threads.get(threadId, { startup: true }), "messages", () => {
      if (!isCancelled()) markStep("messages", "done");
    });
  }
}

function useBootSelection({ agentsLoaded, activeAgentId, preferredThreadId, onPickAgent }: {
  agentsLoaded: boolean;
  activeAgentId: string | null;
  preferredThreadId: Props["preferredThreadId"];
  onPickAgent: Props["onPickAgent"];
}) {
  // Keeps the transitioning agent's icon visible during the fade-out.
  const [pickedId, setPickedId] = useState<string | null>(null);
  const [dismissing, setDismissing] = useState(false);
  const [done, setDone] = useState(false);
  const dismissTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [steps, setSteps] = useState(() => initialSteps(agentsLoaded, agentsLoaded && Boolean(activeAgentId)));
  const markStep = useCallback<MarkStep>((key, status) => {
    setSteps((prev) => prev.map((s) => (s.key === key ? { ...s, status } : s)));
  }, []);

  const handlePick = useCallback((id: string, threadId?: string) => {
    if (pickedId) return;
    setPickedId(id);
    if (threadId) onPickAgent(id, threadId);
    else onPickAgent(id);
  }, [onPickAgent, pickedId]);

  // Warm the profile, config, and thread before handing over to chat.
  useEffect(() => {
    const id = activeAgentId ?? pickedId;
    if (!id || !agentsLoaded || done) return;
    setDismissing(false);
    setSteps(initialSteps(true, true));

    let cancelled = false;
    const settle = (key: string) => () => {
      if (!cancelled) markStep(key, "done");
    };
    void (async () => {
      await Promise.allSettled([
        warmRead(api.profile.get({ startup: true }), "profile", settle("profile")),
        warmRead(api.agents.get(id, { startup: true }), "agent", settle("agent")),
        warmConversation(id, preferredThreadId, markStep, () => cancelled),
      ]);
      if (cancelled) return;
      // Brief grace period so the user sees the ready state before the screen fades.
      dismissTimerRef.current = setTimeout(() => {
        if (cancelled) return;
        setDismissing(true);
        dismissTimerRef.current = setTimeout(() => setDone(true), 500);
      }, 250);
    })();

    return () => {
      cancelled = true;
      if (dismissTimerRef.current) clearTimeout(dismissTimerRef.current);
    };
  }, [activeAgentId, pickedId, preferredThreadId, agentsLoaded, markStep, done]);

  return { pickedId, dismissing, done, steps, handlePick };
}

interface AdoptionSetters {
  setAdoption: Dispatch<SetStateAction<VersionAdoptionState | null>>;
  setLiveLabel: Dispatch<SetStateAction<string | null>>;
  setBusy: Dispatch<SetStateAction<VersionAdoptionAction | null>>;
}

// Returns whether a workflow result marked the adoption complete, or undefined when the event says nothing.
function applyRunEvent(event: SSEEventType, { setAdoption, setLiveLabel }: AdoptionSetters): boolean | undefined {
  if (event.type === "status") {
    setLiveLabel(event.label);
  } else if (event.type === "tool_progress") {
    if (event.name === "workflow_progress") setLiveLabel(event.text);
  } else if (event.type === "tool_call") {
    const progress = event.name === "workflow_progress";
    if (progress) setAdoption((prev) => prev ? applyWorkflowProgressPreview(prev, event.arguments) : prev);
    setLiveLabel(progress ? "updating workflow" : `checking ${event.name}`);
  } else if (event.type === "tool_result" && event.name === "workflow_progress") {
    const next = workflowAdoptionState(event.result);
    if (next) {
      setAdoption(next);
      setLiveLabel(null);
      return next.status === "done" || next.phase === "complete";
    }
  }
  return undefined;
}

async function runAdoption(started: VersionAdoptionState, signal: AbortSignal, isCancelled: () => boolean, setters: AdoptionSetters) {
  const { setAdoption, setLiveLabel, setBusy } = setters;
  setBusy("start");
  setLiveLabel("analyzing impact radius");
  let completedByWorkflow = false;
  try {
    if (isCancelled()) return;
    setAdoption(started);
    if (!started.adoption_thread_id || !started.adoption_prompt) {
      setLiveLabel(null);
      return;
    }

    await submitRun(started.adoption_thread_id, started.adoption_prompt, signal, RUN_FILTERS);
    for await (const raw of subscribeRun(started.adoption_thread_id, signal, RUN_FILTERS)) {
      if (isCancelled()) return;
      let event: SSEEventType;
      try { event = JSON.parse(raw) as SSEEventType; } catch { continue; }
      if (event.type === "error") throw new Error(event.message);
      if (event.type === "done") {
        if (!completedByWorkflow) {
          const doneState = await api.lifecycle.adoption.action("mark_done");
          if (!isCancelled()) setAdoption(doneState);
        }
        if (!isCancelled()) setLiveLabel(null);
        break;
      }
      completedByWorkflow = applyRunEvent(event, setters) ?? completedByWorkflow;
    }
  } catch {
    if (!isCancelled()) {
      setAdoption((prev) => prev ? { ...prev, status: "failed", error: "Version adoption run failed." } : prev);
      setLiveLabel(null);
    }
  } finally {
    if (!isCancelled()) setBusy(null);
  }
}

function useBootAdoption(agentsLoaded: boolean, defaultAgent: AgentConfig | null, handlePick: (id: string) => void) {
  const [adoption, setAdoption] = useState<VersionAdoptionState | null>(null);
  const [adoptionBusy, setBusy] = useState<VersionAdoptionAction | null>(null);
  const [adoptionLiveLabel, setLiveLabel] = useState<string | null>(null);
  const adoptionRef = useRef<VersionAdoptionState | null>(null);
  const runStartedRef = useRef<string | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  adoptionRef.current = adoption;

  useEffect(() => {
    if (!agentsLoaded || !defaultAgent) return;
    let cancelled = false;
    void api.lifecycle.adoption.get()
      .then((state) => {
        if (!cancelled) setAdoption(state);
      })
      .catch(() => {
        if (!cancelled) setAdoption(null);
      });
    return () => { cancelled = true; };
  }, [agentsLoaded, defaultAgent]);

  useEffect(() => () => {
    abortRef.current?.abort();
  }, []);

  const {
    status, adoption_thread_id: threadId, adoption_prompt: prompt,
    default_agent_id: agentId, current_version: version,
  }: Partial<VersionAdoptionState> = adoption ?? {};

  useEffect(() => {
    const snapshot = adoptionRef.current;
    if (!agentsLoaded || !defaultAgent || !snapshot) return;
    if (status !== "running" || !threadId || !prompt || agentId !== defaultAgent.id) return;
    const key = `${version}:${agentId}:${threadId}`;
    if (runStartedRef.current === key) return;
    runStartedRef.current = key;
    const ctrl = new AbortController();
    abortRef.current = ctrl;
    let cancelled = false;
    void runAdoption(snapshot, ctrl.signal, () => cancelled, { setAdoption, setLiveLabel, setBusy });
    return () => { cancelled = true; };
  }, [status, threadId, prompt, agentId, version, agentsLoaded, defaultAgent]);

  async function handleAdoptionAction(action: VersionAdoptionAction) {
    if (adoptionBusy) return;
    const starting = action === "start" || action === "retry";
    if (starting && adoption?.status === "running" && adoption.default_agent_id) {
      handlePick(adoption.default_agent_id);
      return;
    }
    setBusy(action);
    try {
      const next = await api.lifecycle.adoption.action(action);
      setAdoption(next);
      if (starting && next.default_agent_id) runStartedRef.current = null;
    } catch {
      setAdoption((prev) => prev ? { ...prev, status: "failed", error: "Could not update adoption status." } : prev);
    } finally {
      setBusy(null);
    }
  }

  async function handleAdoptionItemRetry(itemId: string) {
    if (adoptionBusy || adoption?.status === "running") return;
    setBusy("retry");
    try {
      setAdoption(await api.lifecycle.adoption.retryItem(itemId));
      runStartedRef.current = null;
    } catch {
      setAdoption((prev) => prev ? { ...prev, error: "Could not retry that step." } : prev);
    } finally {
      setBusy(null);
    }
  }

  return { adoption, adoptionBusy, adoptionLiveLabel, handleAdoptionAction, handleAdoptionItemRetry };
}

function bootPickerState(focusAgent: AgentConfig | null, defaultAgent: AgentConfig | null, phase: Phase, adoption: VersionAdoptionState | null) {
  // The tile keeps the default agent through loading/pick and the picked agent while opening.
  const tileAgent = focusAgent ?? defaultAgent;
  const showAdoption =
    phase === "pick" &&
    adoption !== null &&
    adoption.default_agent_id === defaultAgent?.id &&
    (adoption.status === "pending" || adoption.status === "running" || adoption.status === "failed" || adoption.status === "done");
  // Pending/running adoption blocks the tile so the review gate can't be bypassed; first adoption is exempt.
  const adoptionBlocksTile = showAdoption
    && !adoption?.is_first_adoption
    && (adoption?.status === "pending" || adoption?.status === "running");
  const tileClickable = phase === "pick" && tileAgent !== null && !adoptionBlocksTile;
  const adoptionTitle = adoption?.is_first_adoption
    ? `Adopting ${adoption.current_version}`
    : `Updated to ${adoption?.current_version ?? "new version"}`;
  const adoptionNeedsAttention = adoption?.checklist.some((item) => item.status === "needs_attention") === true;

  return { tileAgent, showAdoption, adoptionBlocksTile, tileClickable, adoptionTitle, adoptionNeedsAttention };
}

type AdoptionView = ReturnType<typeof useBootAdoption> & ReturnType<typeof bootPickerState>;

function AgentAvatar({ agent, className }: { agent: AgentConfig; className: string }) {
  return (
    <div className={`bg-gradient-to-br ${gradientFor(agent.id)} flex items-center justify-center font-bold text-white select-none ${className}`}>
      {agent.icon ? (
        // eslint-disable-next-line @next/next/no-img-element
        <img src={agent.icon} alt="" className="w-full h-full object-cover" />
      ) : (
        agent.name.charAt(0).toUpperCase()
      )}
    </div>
  );
}

function BootAgentTile({ phase, adoption, handlePick }: {
  phase: Phase;
  adoption: AdoptionView;
  handlePick: (id: string) => void;
}) {
  const { tileAgent, tileClickable, adoptionBlocksTile } = adoption;
  return (
    <div className="boot-screen-tile relative z-10 h-44 w-44 lg:h-56 lg:w-56">
      {tileAgent ? (
        <button
          type="button"
          onClick={tileClickable ? () => handlePick(tileAgent.id) : undefined}
          disabled={!tileClickable}
          aria-label={
            tileClickable
              ? `Open ${tileAgent.name}`
              : adoptionBlocksTile
                ? `Review the ${adoption.adoption?.current_version ?? "update"} adoption checklist below before opening ${tileAgent.name}`
                : `Opening ${tileAgent.name}`
          }
          className={[
            "absolute inset-0 rounded-3xl overflow-hidden",
            "ring-1 ring-border/50 ring-offset-4 ring-offset-surface",
            "shadow-xl shadow-black/10",
            tileClickable
              ? "hover:ring-accent/50 hover:shadow-black/15 transition-colors transition-shadow duration-200 ease-out motion-reduce:transition-none cursor-pointer"
              : "cursor-default",
          ].join(" ")}
        >
          <AgentAvatar agent={tileAgent} className="absolute inset-0 text-5xl" />
          {/* "default" pill fades rather than unmounts so the tile never flashes. */}
          <span
            className={[
              "absolute top-2 right-2 text-[10px] font-medium",
              "px-1.5 py-0.5 rounded-full text-white bg-accent/80",
              "backdrop-blur-sm shadow transition-opacity duration-200 motion-reduce:transition-none",
              phase === "pick" && tileAgent.is_default ? "opacity-100" : "opacity-0",
            ].join(" ")}
          >
            default
          </span>
          <div className="absolute inset-x-0 bottom-0 pt-10 pb-3 px-3 bg-gradient-to-t from-black/85 via-black/55 to-transparent">
            <p className="text-base font-semibold text-white drop-shadow-sm truncate text-center">
              {tileAgent.name}
            </p>
          </div>
        </button>
      ) : (
        <div
          className="absolute inset-0 rounded-3xl bg-surface-2/60 ring-2 ring-border/30 ring-offset-4 ring-offset-surface"
          aria-hidden
        />
      )}
    </div>
  );
}

function BootAgentChoices({ phase, recentAgents, defaultAgent, adoption, handlePick, onCreateAgent, agentsError, onRetryAgents }: {
  phase: Phase;
  recentAgents: AgentConfig[];
  defaultAgent: AgentConfig | null;
  adoption: AdoptionView;
  handlePick: (id: string, threadId?: string) => void;
  onCreateAgent: () => void;
  agentsError: string | null;
  onRetryAgents?: () => void;
}) {
  const state = adoption.adoption;
  return (
    // Fixed-size slot; the recent list toggles opacity so picker → opening is a fade, not a layout shift.
    <div className="boot-screen-recent-slot w-48 min-h-[12rem] relative lg:w-72 lg:min-h-[13rem]">
      <div
        className={[
          "absolute inset-x-0 top-0 flex flex-col items-center gap-2",
          "transition-opacity duration-200 motion-reduce:transition-none",
          phase === "pick" && recentAgents.length > 0 && !adoption.showAdoption
            ? "opacity-100"
            : "opacity-0 pointer-events-none",
        ].join(" ")}
      >
        <p className="text-xs text-fg-faint">
          Recent
        </p>
        <div className="flex flex-col gap-1.5 w-full">
          {recentAgents.map((a) => (
            <button
              key={a.id}
              type="button"
              onClick={() => handlePick(a.id)}
              title={a.identity || a.name}
              aria-label={`Open ${a.name}`}
              disabled={phase !== "pick"}
              className="flex items-center gap-3 px-3 py-2 rounded-xl border border-border/60 bg-surface-2/60 hover:bg-surface-3 hover:border-border transition-colors text-left"
            >
              <AgentAvatar agent={a} className="w-9 h-9 shrink-0 rounded-lg text-sm overflow-hidden" />
              <p className="text-sm text-fg-muted truncate flex-1">
                {a.name}
              </p>
            </button>
          ))}
        </div>
      </div>

      <AdoptionChecklist
        adoption={adoption}
        onOpenAdoption={() => {
          const agentId = state?.default_agent_id;
          if (agentId) handlePick(agentId, state?.adoption_thread_id ?? undefined);
        }}
      />
      {phase === "pick" && !defaultAgent && recentAgents.length === 0 && (
        agentsError ? (
          <div role="alert" className="absolute inset-x-0 top-0 flex flex-col items-center gap-2 px-3 text-center">
            <p className="text-xs text-red-700 dark:text-red-400">
              Could not load agents: {agentsError}
            </p>
            {onRetryAgents && (
              <button
                type="button"
                onClick={onRetryAgents}
                className="inline-flex items-center gap-1.5 rounded-lg border border-border bg-surface-2 px-3 py-2 text-xs font-medium text-fg transition-colors hover:bg-surface-3"
              >
                Retry
              </button>
            )}
          </div>
        ) : (
          <div className="absolute inset-x-0 top-0 flex flex-col items-center gap-2 px-3 text-center">
            <p className="text-xs text-fg-faint">
              Create an agent to start chatting.
            </p>
            <button
              type="button"
              onClick={onCreateAgent}
              className="inline-flex items-center gap-1.5 rounded-lg border border-accent/40 bg-accent/10 px-3 py-2 text-xs font-medium text-fg transition-colors hover:bg-accent/20"
            >
              <Plus size={14} /> Create an agent
            </button>
          </div>
        )
      )}
    </div>
  );
}

const ADAPT_BUTTON_CLASS =
  "flex-1 rounded-lg border border-accent/40 bg-accent/15 px-2 py-1 text-[10px] font-medium text-fg hover:bg-accent/20 disabled:opacity-60";

function AdoptionChecklist({ adoption: view, onOpenAdoption }: { adoption: AdoptionView; onOpenAdoption: () => void }) {
  const { adoption, adoptionBusy, adoptionTitle, adoptionLiveLabel, adoptionNeedsAttention, handleAdoptionAction, handleAdoptionItemRetry } = view;
  if (!view.showAdoption || !adoption) return null;
  // Dismissing would mark the version adopted with unresolved items, so route the user to the conversation instead.
  const needsUserAction = adoptionNeedsAttention && Boolean(adoption.default_agent_id);
  const showOpenAdoption = needsUserAction && adoption.status !== "pending";
  const busy = adoptionBusy !== null;
  return (
    <WorkflowChecklist
      eyebrow="Version check"
      title={adoptionTitle}
      phaseLabel={adoption.phase === "impact_radius" ? "phase 1" : adoption.phase === "adoption" ? "phase 2" : adoption.status === "failed" ? "attention" : adoption.status}
      summary={adoptionLiveLabel ?? adoption.summary}
      items={adoption.checklist}
      error={adoption.error}
      onRetryItem={(item) => void handleAdoptionItemRetry(item.id)}
      canRetryItem={(item) => item.id !== "fetch-changes"}
      retryDisabled={busy || adoption.status === "running"}
    >
      {adoption.status === "done" && (
        <p className="mt-2 rounded-lg border border-border/50 bg-surface px-2 py-1 text-[10px] leading-snug text-fg-muted">
          {needsUserAction
            ? "Summary ready. Open the adaptation to review the actions that still need you."
            : "Summary ready. No pending adoption actions were flagged."}
        </p>
      )}
      <div className="mt-2 flex gap-1.5">
        {adoption.status === "running" ? (
          <span className="flex-1 rounded-lg border border-border/60 bg-surface px-2 py-1 text-center text-[10px] font-medium text-fg-muted">
            Running
          </span>
        ) : adoption.status === "done" ? null : (
          <button
            type="button"
            onClick={() => void handleAdoptionAction(adoption.status === "failed" ? "retry" : "start")}
            disabled={busy}
            className={ADAPT_BUTTON_CLASS}
          >
            {adoptionBusy ? "Working" : adoption.status === "failed" ? "Retry" : "Adapt"}
          </button>
        )}
        {showOpenAdoption && (
          <button
            type="button"
            onClick={onOpenAdoption}
            disabled={busy}
            title="Open the adoption conversation to act on items that need you"
            className={ADAPT_BUTTON_CLASS}
          >
            Adapt
          </button>
        )}
        {!needsUserAction && (
          <button
            type="button"
            onClick={() => void handleAdoptionAction("dismiss")}
            disabled={busy}
            className="rounded-lg border border-border/60 bg-surface px-2 py-1 text-[10px] text-fg-muted hover:bg-surface-3 disabled:opacity-60"
          >
            Dismiss
          </button>
        )}
      </div>
    </WorkflowChecklist>
  );
}
