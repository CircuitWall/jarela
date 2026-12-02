import type { StreamChunk } from "./base";
import { encodeWatchdogReason, watchdogTermination } from "./abort-reason";
import { getConfig } from "@/lib/env/config";
import { getOrCreateGlobal } from "@/lib/utils/global-state";
import { publishTransient } from "@/lib/notifications/bus";
import { randomUUID } from "node:crypto";

// In-memory registry of in-flight agent runs, keyed by thread_id. When the user
// switches agents mid-stream, the run keeps going server-side; if they return
// (or open a second tab), they re-attach via subscribe() and see live deltas.
//
// Trade-offs:
// - Single Node process only. Multi-instance deploys would need a shared
//   pubsub (Redis, NATS) — not in scope for a local app.
// - Buffered events are capped to MAX_BUFFERED so a 100k-token response
//   doesn't pin GBs of memory if every chunk lingers. Late attachers see the
//   most recent slice plus all subsequent events.

type Subscriber = (chunk: StreamChunk, eventId: string) => void;

// Read once at module init. JARELA_RUN_BUFFER_SIZE / JARELA_RUN_REGISTRY_TTL_MS
// override the defaults.
const MAX_BUFFERED = getConfig().runBufferSize;
const RECENT_TTL_MS = getConfig().runRegistryTtlMs;
// Idle (no-progress) ceiling and wall-clock ceiling: read fresh per-run
// from getConfig() so non-restart-required env reloads take effect.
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
  // Final assistant text — useful for notification body without replaying every event.
  final_text: string;
  // Server-side abort: when the user clicks Stop (or the last client
  // disconnects), we signal this controller so the LangGraph stream cancels
  // itself instead of running to completion in the background.
  abort: AbortController;
  // Last activity timestamp — bumped on every broadcast() so the idle
  // watchdog can tell live progress from a wedged stream.
  last_chunk_at: number;
  // Tool-call ids that have been announced (tool_call) but not yet
  // resolved (tool_result). The idle watchdog pauses while this is
  // non-empty: silence between a tool_call and its tool_result is the
  // tool executing, not a wedged provider stream, and tools have their
  // own per-tool timeouts.
  inflight_tools: Set<string>;
  // Per-tool start timestamps for the entries in `inflight_tools`. The
  // wall-clock watchdog uses these (plus `tool_time_ms_done`) to
  // discount tool execution from the agent's wall-clock budget — see
  // `effectiveElapsedMs()`. The agent's wall-clock bounds *agent +
  // provider* time; long-running tools (a big shell exec, a slow MCP
  // call) shouldn't burn it. Each tool already enforces its own
  // per-call timeout (lib/tools/general/exec.ts, lib/tools/web/fetch.ts, MCP SDKs)
  // so a hung tool still terminates — it just doesn't pull the agent
  // loop down with it.
  tool_started_at: Map<string, number>;
  // Cumulative wall-clock time spent inside completed tool calls. Adds
  // on each tool_result; never decreases.
  tool_time_ms_done: number;
  // User messages typed while this run was streaming (ADR-0080). Drained
  // by the agent's preModelHook before the next model call, so steering
  // reaches the model together with the tool results it should react to.
  steering: string[];
  // What the run is doing right now ("preparing", "compacting", "thinking",
  // "responding", "tool"), with the label the chat shows for it. Lets a
  // client that is not attached to the stream still report the activity.
  phase: string;
  phase_label: string;
  // Count of model-output chunks (text, thinking, tool calls) broadcast so
  // far. The watchdog uses it to tell "the provider never sent its first
  // token" from "the provider stalled mid-reply", which are different bugs
  // with different fixes.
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

// Cold-attach waiters: subscribers that opened a GET /run before the
// server-side run actually called startRun (typical for triggers /
// scheduler / watcher, which submit through `after()` + the per-thread
// queue, so there's a real delay between the user clicking "Run now"
// and the registry entry appearing). Resolved by `startRun` below.
const waiters = registryState.waiters;

/** Wait up to `timeoutMs` for a run to be registered on `thread_id`.
 *  Resolves immediately with the current run if one is already active,
 *  with the new run when `startRun` fires inside the window, or with
 *  `null` on timeout. `timeoutMs <= 0` short-circuits to the current
 *  state without waiting. Caller is responsible for closing the SSE
 *  stream when this resolves null. */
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

// Synthesise a typed error chunk for the watchdog termination paths and
// fan it out to subscribers BEFORE flipping `status` to "error". The order
// matters: `broadcast()`'s status guard drops any chunk delivered after
// `finishRun()` has run, so calling finishRun first would silently swallow
// the error and the client's EventSource would just see the connection
// close with no terminal event — bubble keeps spinning, no toast. Doing
// it the other way around lets the client receive a real error event,
// render a "Run timed out" toast, and (if the consumer wires it up)
// trigger an auto-retry path. Followed by `done` so the consumer's
// for-await loop can break cleanly without waiting for an EOF.
function emitWatchdogTermination(
  run: ActiveRun,
  code: "run_idle_timeout" | "run_max_timeout",
  message: string,
): void {
  if (run.status !== "running") return;
  // Direct registry mutation so the broadcast goes through the regular
  // path (subscribers + buffer + seq stamp) without re-entering any of
  // the watchdog scheduling. Mirrors broadcast() but bypasses the
  // status check we'd otherwise be racing against.
  run.last_chunk_at = Date.now();
  const errChunk: StreamChunk = { type: "error", data: { message, code } };
  publishEvent(run, errChunk);
  // Pair with a synthetic `done` so the client's consume() loop breaks
  // on a terminal event rather than waiting for the EventSource to close.
  const doneChunk: StreamChunk = { type: "done", data: {} };
  publishEvent(run, doneChunk);
}

// Self-rearming idle watchdog. Fires when no chunk has arrived for
// `idleMs`; otherwise reschedules itself for `(last_chunk_at + idleMs) -
// now`. We never carry a handle on the run — the closure just bails if
// the run is no longer the registry's entry or no longer running.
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
      // Tool execution in progress — silence here is the tool working,
      // not a wedged provider stream. Skip the kill, re-check in idleMs.
      // The tool_result will bump last_chunk_at when it lands.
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

// Wall-clock elapsed minus time spent inside tool calls (both completed and
// currently in flight). The wall-clock watchdog uses this so a 5-minute
// shell exec or a slow MCP roundtrip doesn't burn the agent's budget;
// tools enforce their own timeouts. See ActiveRun.tool_started_at for the
// rationale.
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
      // Tool time pushed the effective elapsed back below the ceiling —
      // re-arm for the remaining budget. Without this, a tool that runs
      // for longer than `max` between firing and resolving would let
      // the next setTimeout overshoot.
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
  // Identity-check: a superseded run must not smear trailing chunks onto
  // the replacement entry in the registry.
  if (runs.get(run.thread_id) !== run) return;
  run.last_chunk_at = Date.now();
  // Heartbeats exist solely to reset the idle watchdog when the provider
  // is producing chunks that don't surface downstream (most commonly
  // partial tool-call args while the model streams a large file_write
  // body). The last_chunk_at bump above is the entire payload — don't
  // buffer, don't fan out to subscribers, or the SSE wire would carry
  // meaningless tick events.
  if (chunk.type === "heartbeat") return;
  trackPhase(run, chunk);
  if (chunk.type === "text_delta" || chunk.type === "thinking_delta" || chunk.type === "tool_call") {
    // Anything the model itself produced counts as progress for the idle
    // watchdog's "did this run ever get going?" diagnostic.
    run.output_chunks = (run.output_chunks ?? 0) + 1;
  }
  if (chunk.type === "text_delta") {
    run.final_text += (chunk.data.delta as string) ?? "";
  } else if (chunk.type === "reset_text") {
    // Output-validator retry (ADR-0037) discarding a flagged completed
    // reply — see StreamChunk in base.ts.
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
        // The tool just gave the agent its budget back; re-arm the
        // wall-clock watchdog against the new effective elapsed.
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
  // Identity-check: a stale run finishing late must not flip the
  // replacement's status or evict it from the registry.
  if (runs.get(run.thread_id) !== run) return;
  const wasRunning = run.status === "running";
  run.status = status;
  run.finished_at = Date.now();
  if (wasRunning) publishTransient({ type: "activity_update", active_runs: getActiveRunCount() });
  // Drop subscribers — late attachers should NOT keep getting events on a
  // dead run. They'll get the buffered events on subscribe and that's it.
  run.subscribers.clear();
  // Auto-evict after TTL so memory doesn't grow with every conversation.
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

// Signal the agent stream to cancel. The stream loop in the route is wired
// to listen on the AbortController and exit early, emitting an error chunk
// the client (and the queue-drain hook) can react to. Idempotent.
export function abortRun(thread_id: string, reason = "user_interrupted"): boolean {
  const run = runs.get(thread_id);
  if (!run || run.status !== "running") return false;
  if (!run.abort.signal.aborted) {
    try { run.abort.abort(reason); } catch { /* */ }
  }
  return true;
}

// Queue a user message typed while `thread_id` is streaming (ADR-0080).
// Returns false when there is nothing to steer, so the caller can fall back
// to starting a fresh turn.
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

// Abort every currently-running run. Used by the graceful-shutdown path so
// LangGraph stream loops bail out instead of continuing past process exit.
// Returns the number of runs that were signalled.
export function abortAllRuns(reason = "server_shutdown"): number {
  let count = 0;
  for (const run of runs.values()) {
    if (run.status !== "running") continue;
    if (run.abort.signal.aborted) continue;
    try { run.abort.abort(reason); count++; } catch { /* */ }
  }
  return count;
}

// Poll until every run has transitioned out of "running" (or until the
// caller-supplied deadline elapses). Used during graceful shutdown after
// `abortAllRuns()` so the stream `finally` blocks have a chance to flush
// the trailing error chunk and call `finishRun()`. Resolves to the count
// of runs still stuck in "running" when the deadline hit (0 = clean).
export async function waitForRunsToSettle(timeoutMs: number): Promise<number> {
  const deadline = Date.now() + Math.max(0, timeoutMs);
  while (Date.now() < deadline) {
    let stillRunning = 0;
    for (const run of runs.values()) if (run.status === "running") stillRunning++;
    if (stillRunning === 0) return 0;
    await new Promise<void>((resolve) => setTimeout(resolve, 50));
  }
  let stillRunning = 0;
  for (const run of runs.values()) if (run.status === "running") stillRunning++;
  return stillRunning;
}

// Replays buffered events synchronously, then subscribes for live ones.
// Returns an unsubscribe fn. Caller is responsible for calling it.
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
