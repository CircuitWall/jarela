import type { StreamChunk } from "./base";
import { encodeWatchdogReason, watchdogTermination } from "./abort-reason";
import { getConfig } from "@/lib/env/config";
import { getOrCreateGlobal } from "@/lib/utils/global-state";
import { publishTransient } from "@/lib/notifications/bus";
import { randomUUID } from "node:crypto";

// In-memory registry of in-flight runs by thread_id. Runs continue server-side
// when the user switches away; subscribe() re-attaches to live deltas.
// Single-process only. The event buffer is capped at MAX_BUFFERED, so late
// attachers see the most recent slice plus everything after.

type Subscriber = (chunk: StreamChunk, eventId: string) => void;

// Read once at module init.
const MAX_BUFFERED = getConfig().runBufferSize;
const RECENT_TTL_MS = getConfig().runRegistryTtlMs;
// Read per run so env reloads take effect without a restart.
function runIdleMs(): number { return getConfig().runIdleMs; }
function runMaxMs(): number { return getConfig().runMaxMs; }

export interface ActiveRun {
  id: string;
  event_sequence: number;
  thread_id: string;
  agent_id: string | null;
  started_at: number;
  finished_at: number | null;
  status: "running" | "done" | "error";
  events: StreamChunk[];
  subscribers: Set<Subscriber>;
  // Final assistant text, for notification bodies without replaying events.
  final_text: string;
  // Stop / last-client disconnect cancels the LangGraph stream through this.
  abort: AbortController;
  // Bumped on every broadcast() so the idle watchdog sees live progress.
  last_chunk_at: number;
  // Announced but unresolved tool calls. The idle watchdog pauses while
  // non-empty: tools run silently and enforce their own timeouts.
  inflight_tools: Set<string>;
  // Start times of in-flight tools. With `tool_time_ms_done`, tool time is
  // excluded from the wall-clock budget, which bounds agent + provider time.
  tool_started_at: Map<string, number>;
  tool_time_ms_done: number;
  // Messages typed mid-run (ADR-0080), drained before the next model call.
  steering: string[];
  // Current activity and its chat label, for clients not attached to the stream.
  phase: string;
  phase_label: string;
  // Model-output chunks so far; tells "never started" from "stalled mid-reply".
  output_chunks: number;
}

const registryState = getOrCreateGlobal("__jarela_active_run_registry", () => ({
  runs: new Map<string, ActiveRun>(),
  waiters: new Map<string, Set<(run: ActiveRun) => void>>(),
}));
const runs = registryState.runs;

for (const run of runs.values()) {
  if (typeof run.id !== "string" || !run.id || !Number.isSafeInteger(run.event_sequence)) {
    run.id = randomUUID();
    run.event_sequence = run.events.length;
  }
}

// Subscribers that attached before startRun (queued triggers, scheduler,
// watcher); resolved by `startRun`.
const waiters = registryState.waiters;

/** Wait up to `timeoutMs` for a run on `thread_id`: the current run, the one
 *  `startRun` registers in time, or null on timeout (`<= 0` never waits). */
export function waitForRun(thread_id: string, timeoutMs: number): Promise<ActiveRun | null> {
  const existing = runs.get(thread_id);
  if (existing) return Promise.resolve(existing);
  if (timeoutMs <= 0) return Promise.resolve(null);
  return new Promise((resolve) => {
    let set = waiters.get(thread_id);
    if (!set) { set = new Set(); waiters.set(thread_id, set); }
    const fn = (run: ActiveRun) => { clearTimeout(timer); resolve(run); };
    set.add(fn);
    const timer = setTimeout(() => {
      const cur = waiters.get(thread_id);
      cur?.delete(fn);
      if (cur && cur.size === 0) waiters.delete(thread_id);
      resolve(null);
    }, timeoutMs);
    timer.unref?.();
  });
}

export function startRun(thread_id: string, agent_id: string | null): ActiveRun {
  // If a stale completed run exists, drop it before starting a new one.
  const existing = runs.get(thread_id);
  if (existing && existing.status === "running") {
    throw new Error(`A run is already active for thread ${thread_id}`);
  }
  const now = Date.now();
  const run: ActiveRun = {
    id: randomUUID(),
    event_sequence: 0,
    thread_id,
    agent_id,
    started_at: now,
    finished_at: null,
    status: "running",
    events: [],
    subscribers: new Set(),
    final_text: "",
    abort: new AbortController(),
    last_chunk_at: now,
    inflight_tools: new Set<string>(),
    tool_started_at: new Map<string, number>(),
    tool_time_ms_done: 0,
    steering: [],
    phase: "starting",
    phase_label: "Starting…",
    output_chunks: 0,
  };
  runs.set(thread_id, run);
  publishTransient({ type: "activity_update", active_runs: getActiveRunCount() });
  // Wake any GET subscribers that attached before the run was registered.
  const pending = waiters.get(thread_id);
  if (pending) {
    waiters.delete(thread_id);
    for (const fn of pending) {
      try { fn(run); } catch { /* waiter errored, ignore */ }
    }
  }
  scheduleIdleWatchdog(run);
  scheduleMaxWatchdog(run);
  return run;
}

// Publish a typed error then `done` BEFORE finishRun flips the status;
// otherwise subscribers are dropped and the client never sees a terminal event.
function emitWatchdogTermination(
  run: ActiveRun,
  code: "run_idle_timeout" | "run_max_timeout",
  message: string,
): void {
  if (run.status !== "running") return;
  // publishEvent directly, without re-entering watchdog scheduling.
  run.last_chunk_at = Date.now();
  publishEvent(run, { type: "error", data: { message, code } });
  publishEvent(run, { type: "done", data: {} });
}

// Self-rearming idle watchdog; bails once the run is replaced or finished.
function scheduleIdleWatchdog(run: ActiveRun): void {
  const idleMs = runIdleMs();
  const fireIn = Math.max(0, (run.last_chunk_at + idleMs) - Date.now());
  setTimeout(() => {
    const cur = runs.get(run.thread_id);
    if (cur !== run) return;
    if (run.status !== "running") return;
    const idle = Date.now() - run.last_chunk_at;
    if (idle < idleMs) {
      scheduleIdleWatchdog(run);
      return;
    }
    if (run.inflight_tools.size > 0) {
      // A tool is running; its result will bump last_chunk_at.
      setTimeout(() => scheduleIdleWatchdog(run), idleMs).unref?.();
      return;
    }
    const reason = encodeWatchdogReason("run_idle_timeout", {
      idleMs: Math.round(idle),
      idleLimitMs: idleMs,
      elapsedMs: Date.now() - run.started_at,
      phase: run.phase,
      producedOutput: (run.output_chunks ?? 0) > 0,
    });
    const termination = watchdogTermination(reason);
    console.warn(
      `[run-registry] idle watchdog: force-finishing stalled run for thread ${run.thread_id} ` +
        `after ${idle}ms of no progress (phase=${run.phase}, ` +
        `output_chunks=${run.output_chunks ?? 0}, elapsed=${Date.now() - run.started_at}ms)`,
    );
    emitWatchdogTermination(run, "run_idle_timeout", termination?.message ?? "Run timed out.");
    try { run.abort.abort(reason); } catch { /* */ }
    finishRun(run, "error");
  }, fireIn).unref?.();
}

// Wall-clock elapsed minus completed and in-flight tool time.
function effectiveElapsedMs(run: ActiveRun, now: number): number {
  let inflightToolMs = 0;
  for (const startedAt of run.tool_started_at.values()) {
    inflightToolMs += Math.max(0, now - startedAt);
  }
  return Math.max(0, (now - run.started_at) - run.tool_time_ms_done - inflightToolMs);
}

function scheduleMaxWatchdog(run: ActiveRun): void {
  const max = runMaxMs();
  const now = Date.now();
  const fireIn = Math.max(0, max - effectiveElapsedMs(run, now));
  setTimeout(() => {
    const cur = runs.get(run.thread_id);
    if (cur !== run) return;
    if (run.status !== "running") return;
    const elapsed = effectiveElapsedMs(run, Date.now());
    if (elapsed < max) {
      // Tool time pushed effective elapsed below the ceiling; re-arm.
      scheduleMaxWatchdog(run);
      return;
    }
    console.warn(`[run-registry] wall-clock watchdog: force-finishing run for thread ${run.thread_id} after ${elapsed}ms of agent time (excluding tool execution)`);
    const reason = encodeWatchdogReason("run_watchdog_timeout", {
      elapsedMs: Math.round(elapsed),
      phase: run.phase,
      producedOutput: (run.output_chunks ?? 0) > 0,
    });
    const termination = watchdogTermination(reason);
    emitWatchdogTermination(
      run,
      "run_max_timeout",
      termination?.message ??
        `Run exceeded the wall-clock limit (${Math.round(max / 1000)}s of agent time, excluding tool execution). ` +
          "The agent was force-stopped. Try a smaller scope or raise JARELA_RUN_MAX_MS if this is expected.",
    );
    try { run.abort.abort(reason); } catch { /* */ }
    finishRun(run, "error");
  }, fireIn).unref?.();
}

// Mirrors the labels hooks/useSSE.ts derives from the same chunks.
function trackPhase(run: ActiveRun, chunk: StreamChunk): void {
  const data = (chunk.data ?? {}) as { phase?: unknown; label?: unknown; name?: unknown; id?: unknown };
  const set = (phase: string, label: string) => { run.phase = phase; run.phase_label = label; };
  if (chunk.type === "status") {
    const phase = typeof data.phase === "string" && data.phase ? data.phase : run.phase;
    const label = typeof data.label === "string" && data.label.trim() ? data.label : "Thinking…";
    set(phase, label);
  } else if (chunk.type === "text_delta") {
    set("responding", "Responding…");
  } else if (chunk.type === "thinking_delta") {
    if (run.inflight_tools.size === 0) set("thinking", "Thinking…");
  } else if (chunk.type === "tool_call") {
    const name = typeof data.name === "string" && data.name ? data.name : "tool";
    set("tool", `Using ${name}…`);
  } else if (chunk.type === "tool_result") {
    const remaining = typeof data.id === "string" ? [...run.inflight_tools].filter((id) => id !== data.id) : [...run.inflight_tools];
    if (remaining.length === 0) set("thinking", "Thinking…");
  }
}

export function broadcast(run: ActiveRun, chunk: StreamChunk): void {
  // A superseded run must not smear chunks onto its replacement.
  if (runs.get(run.thread_id) !== run) return;
  run.last_chunk_at = Date.now();
  // Heartbeats only reset the idle watchdog; never buffer or send them.
  if (chunk.type === "heartbeat") return;
  trackPhase(run, chunk);
  if (chunk.type === "text_delta" || chunk.type === "thinking_delta" || chunk.type === "tool_call") {
    run.output_chunks = (run.output_chunks ?? 0) + 1;
  }
  if (chunk.type === "text_delta") {
    run.final_text += (chunk.data.delta as string) ?? "";
  } else if (chunk.type === "reset_text") {
    // ADR-0037 replacement retry discarding a flagged reply.
    run.final_text = "";
  } else if (chunk.type === "tool_call") {
    const id = (chunk.data as { id?: string }).id;
    if (id) {
      run.inflight_tools.add(id);
      run.tool_started_at.set(id, Date.now());
    }
  } else if (chunk.type === "tool_result") {
    const id = (chunk.data as { id?: string }).id;
    if (id) {
      run.inflight_tools.delete(id);
      const startedAt = run.tool_started_at.get(id);
      if (startedAt !== undefined) {
        run.tool_time_ms_done += Math.max(0, Date.now() - startedAt);
        run.tool_started_at.delete(id);
        // The tool returned budget to the agent; re-arm the wall-clock watchdog.
        scheduleMaxWatchdog(run);
      }
    }
  }
  publishEvent(run, chunk);
}

function publishEvent(run: ActiveRun, chunk: StreamChunk): void {
  const eventId = `${run.id}:${++run.event_sequence}`;
  run.events.push(chunk);
  if (run.events.length > MAX_BUFFERED) run.events.shift();
  for (const fn of run.subscribers) {
    try { fn(chunk, eventId); } catch { /* subscriber errored, ignore */ }
  }
}

export function finishRun(run: ActiveRun, status: "done" | "error"): void {
  // A stale run finishing late must not touch its replacement.
  if (runs.get(run.thread_id) !== run) return;
  const wasRunning = run.status === "running";
  run.status = status;
  run.finished_at = Date.now();
  if (wasRunning) publishTransient({ type: "activity_update", active_runs: getActiveRunCount() });
  // Late attachers get only the buffered events of a finished run.
  run.subscribers.clear();
  setTimeout(() => {
    const cur = runs.get(run.thread_id);
    if (cur === run) runs.delete(run.thread_id);
  }, RECENT_TTL_MS).unref?.();
}

export function getRun(thread_id: string): ActiveRun | null {
  return runs.get(thread_id) ?? null;
}

export function getActiveRunCount(): number {
  let count = 0;
  for (const run of runs.values()) {
    if (run.status === "running") count++;
  }
  return count;
}

// Idempotently signal the agent stream to cancel.
export function abortRun(thread_id: string, reason = "user_interrupted"): boolean {
  const run = runs.get(thread_id);
  if (!run || run.status !== "running") return false;
  if (!run.abort.signal.aborted) {
    try { run.abort.abort(reason); } catch { /* */ }
  }
  return true;
}

// Queue a message typed mid-run (ADR-0080); false means start a fresh turn.
export function pushSteering(thread_id: string, text: string): boolean {
  const run = runs.get(thread_id);
  if (!run || run.status !== "running" || run.abort.signal.aborted) return false;
  const trimmed = text.trim();
  if (!trimmed) return false;
  run.steering.push(trimmed);
  return true;
}

export function removeSteering(thread_id: string, text: string): boolean {
  const run = runs.get(thread_id);
  if (!run) return false;
  const index = run.steering.lastIndexOf(text.trim());
  if (index < 0) return false;
  run.steering.splice(index, 1);
  return true;
}

// Take everything queued so far, in arrival order. Deliberately not merged
// into a summary — collapsing several messages loses the user's intent.
export function drainSteering(thread_id: string): string[] {
  const run = runs.get(thread_id);
  if (!run || run.steering.length === 0) return [];
  return run.steering.splice(0, run.steering.length);
}

// Graceful shutdown: abort every running run; returns how many were signalled.
export function abortAllRuns(reason = "server_shutdown"): number {
  let count = 0;
  for (const run of runs.values()) {
    if (run.status !== "running") continue;
    if (run.abort.signal.aborted) continue;
    try { run.abort.abort(reason); count++; } catch { /* */ }
  }
  return count;
}

// After abortAllRuns(), wait for stream `finally` blocks to finish their runs.
// Resolves to the count still running at the deadline (0 = clean).
export async function waitForRunsToSettle(timeoutMs: number): Promise<number> {
  const deadline = Date.now() + Math.max(0, timeoutMs);
  while (Date.now() < deadline) {
    if (getActiveRunCount() === 0) return 0;
    await new Promise<void>((resolve) => setTimeout(resolve, 50));
  }
  return getActiveRunCount();
}

// Replay buffered events synchronously, then subscribe; the caller must unsubscribe.
export function subscribe(
  thread_id: string,
  onEvent: Subscriber,
  lastEventId?: string | null,
  recoverReplayGap?: (run: ActiveRun) => void,
): { run: ActiveRun | null; unsubscribe: () => void } {
  const run = runs.get(thread_id);
  if (!run) return { run: null, unsubscribe: () => {} };
  const firstSequence = run.event_sequence - run.events.length + 1;
  let after = 0;
  if (lastEventId || (firstSequence > 1 && recoverReplayGap)) {
    const prefix = `${run.id}:`;
    const sequenceText = lastEventId?.startsWith(prefix) ? lastEventId.slice(prefix.length) : "";
    const sequence = /^\d+$/.test(sequenceText) ? Number(sequenceText) : NaN;
    if (!Number.isSafeInteger(sequence) || sequence < firstSequence - 1 || sequence > run.event_sequence) {
      if (recoverReplayGap) {
        recoverReplayGap(run);
        if (run.status !== "running") return { run, unsubscribe: () => {} };
        run.subscribers.add(onEvent);
        return { run, unsubscribe: () => { run.subscribers.delete(onEvent); } };
      }
      onEvent({
        type: "error",
        data: { code: "stream_replay_gap", message: "The response stream can no longer resume safely. Reload the conversation to read the saved result; do not resubmit actions automatically." },
      }, "");
      return { run, unsubscribe: () => {} };
    }
    after = sequence;
  }
  for (const [index, ev] of run.events.entries()) {
    const sequence = firstSequence + index;
    if (sequence <= after) continue;
    try { onEvent(ev, `${run.id}:${sequence}`); } catch { /* */ }
  }
  if (run.status !== "running") {
    return { run, unsubscribe: () => {} };
  }
  run.subscribers.add(onEvent);
  return {
    run,
    unsubscribe: () => { run.subscribers.delete(onEvent); },
  };
}
