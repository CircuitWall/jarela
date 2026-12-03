"use client";
import { useEffect, useRef, useState, type Dispatch, type SetStateAction } from "react";
import { api, submitRun, subscribeRun } from "@/api/client";
import type { ContentPart, SSEEventType, StreamOptions } from "@/api/types";
import type { ToolEvent } from "@/components/chat/ToolList";
import type { UnifiedHookResult } from "@/hooks/useListState";
import { pushActivity } from "@/lib/ui/loading";

export type { ToolEvent };

type AuthError = { message: string; credential_id?: string; provider?: string } | null;
type SteeredSegment = { id: string; content: string };

type UseSSEState = {
  streaming: boolean;
  streamingContent: string;
  thinkingContent: string;
  toolEvents: ToolEvent[];
  error: string | null;
  authError: AuthError;
  steeredSegments: SteeredSegment[];
};
type UseSSECommands = {
  dismissAuthError: () => void;
  start: (
    threadId: string,
    message: string,
    options?: StreamOptions,
    attachments?: ContentPart[],
    channels?: string[],
    hotSinceSeq?: number | null,
    messageMetadata?: Record<string, unknown>,
    quietActivity?: boolean,
  ) => Promise<{ accepted: boolean }>;
  stop: () => void;
  attach: (threadId: string, quietActivity?: boolean) => Promise<void>;
  /** True from the moment start()/attach() opens a stream until it settles. */
  isLive: () => boolean;
  /** Epoch ms when the last stream settled (0 if none yet). */
  lastSettledAt: () => number;
  clearStreamingContent: () => void;
  clearToolEvents: () => void;
  // ADR-0080 — arm before the steer PATCH so a racing `done` still reconnects; non-destructive.
  armSteeredContinuation: (id: string | null) => void;
  // Undo a reactive split if the steer PATCH was rejected.
  rollbackSteeredSegment: (id: string) => void;
};

type Setter<T> = Dispatch<SetStateAction<T>>;

interface RunDeps {
  setStreaming: Setter<boolean>;
  setStreamingContent: Setter<string>;
  setThinkingContent: Setter<string>;
  setToolEvents: Setter<ToolEvent[]>;
  setError: Setter<string | null>;
  setAuthError: Setter<AuthError>;
  setSteeredSegments: Setter<SteeredSegment[]>;
  toolEventsRef: { current: ToolEvent[] };
  onDoneRef: { current: (() => void) | undefined };
}

interface RunContext extends RunDeps {
  buffer: ReturnType<typeof createStreamingBuffer>;
  activity: ReturnType<typeof createRunActivity>;
  run: {
    abort: AbortController | null;
    live: { busy: boolean; settledAt: number };
    threadId: string | null;
    steerId: string | null;
  };
}

// Tools with a `call` but no `result` yet, in call order — derived from the same events ToolList renders.
function activeToolNames(events: ToolEvent[]): string[] {
  const active = new Map<string, string>();
  for (const ev of events) {
    if (ev.phase === "call") active.set(ev.id, ev.name);
    else if (ev.phase === "result") active.delete(ev.id);
  }
  return [...active.values()];
}

// A quiet run never opens a handle, so status updates during it are no-ops.
function createRunActivity() {
  let handle: ReturnType<typeof pushActivity> | null = null;
  const close = () => {
    handle?.clear();
    handle = null;
  };
  return {
    close,
    open(initial: string) {
      close();
      handle = pushActivity(initial);
    },
    setStatus(label: string) {
      handle?.set(label);
    },
    reportTools(events: ToolEvent[]) {
      const active = activeToolNames(events);
      handle?.set(active[0] ? `Using ${active[0]}…` : "Thinking…");
      handle?.setInflightTools(active.length);
    },
  };
}

// Batches deltas into one state write per animation frame. `text` mirrors the rendered
// buffer for synchronous reads from long-running stream closures.
function createStreamingBuffer(setText: Setter<string>, setThinking: Setter<string>) {
  let text = "";
  let pendingText = "";
  let pendingThinking = "";
  let rafId: number | null = null;

  const writeText = (next: string) => {
    text = next;
    setText(next);
  };
  const flushPending = () => {
    rafId = null;
    if (pendingText) {
      const delta = pendingText;
      pendingText = "";
      writeText(text + delta);
    }
    if (pendingThinking) {
      const delta = pendingThinking;
      pendingThinking = "";
      setThinking((p) => p + delta);
    }
  };
  const scheduleFlush = () => {
    if (rafId !== null) return;
    if (typeof requestAnimationFrame === "undefined") flushPending();
    else rafId = requestAnimationFrame(flushPending);
  };
  const cancelPendingFlush = () => {
    if (rafId !== null && typeof cancelAnimationFrame !== "undefined") cancelAnimationFrame(rafId);
    rafId = null;
    pendingText = "";
    pendingThinking = "";
  };

  return {
    flushPending,
    cancelPendingFlush,
    appendText(delta: string) {
      pendingText += delta;
      scheduleFlush();
    },
    appendThinking(delta: string) {
      pendingThinking += delta;
      scheduleFlush();
    },
    reset() {
      cancelPendingFlush();
      writeText("");
      setThinking("");
    },
    clearStreamingContent() {
      writeText("");
    },
    splitStreamingContent() {
      const content = text + pendingText;
      pendingText = "";
      writeText("");
      return content;
    },
    restoreStreamingContent(content: string) {
      if (content) writeText(content + text);
    },
    // ADR-0037 output-validator retry: drop unflushed and rendered text.
    resetStreamingText() {
      pendingText = "";
      writeText("");
    },
  };
}

function appendToolEvent(ctx: RunContext, event: ToolEvent, report: boolean) {
  ctx.setToolEvents((prev) => {
    const next = [...prev, event];
    if (report) ctx.activity.reportTools(next);
    return next;
  });
}

function restoreSnapshot(ctx: RunContext, event: Extract<SSEEventType, { type: "stream_snapshot" }>) {
  ctx.buffer.reset();
  ctx.buffer.appendText(event.text);
  ctx.buffer.flushPending();
  const restored: ToolEvent[] = event.tool_events.map((tool) => ({
    id: tool.id,
    name: tool.name,
    phase: tool.type === "tool_call" ? "call" : tool.type === "tool_result" ? "result" : "progress",
    payload: tool.type === "tool_call" ? tool.arguments : tool.type === "tool_result" ? tool.result : tool.text,
  }));
  ctx.setToolEvents(restored);
  ctx.activity.reportTools(restored);
  ctx.activity.setStatus(event.message);
}

// Returns true to reconnect for a steered continuation (ADR-0080), false when the run ended.
function finishRun(ctx: RunContext, onDone?: () => void): boolean {
  ctx.buffer.flushPending();
  const steerId = ctx.run.steerId;
  ctx.run.steerId = null;
  if (steerId) {
    // Freeze what rendered under the steering message and reconnect; a non-continuation
    // reconnect resolves to an immediate synthetic `done`.
    const frozen = ctx.buffer.splitStreamingContent();
    if (frozen) ctx.setSteeredSegments((segs) => [...segs, { id: steerId, content: frozen }]);
    return true;
  }
  // Keep streaming/thinking content visible: the consumer swaps it for the persisted message.
  ctx.setStreaming(false);
  ctx.activity.close();
  onDone?.();
  return false;
}

function failRun(ctx: RunContext, event: Extract<SSEEventType, { type: "error" }>, onDone?: () => void) {
  ctx.buffer.cancelPendingFlush();
  ctx.setStreaming(false);
  ctx.activity.close();
  ctx.setError(event.message);
  if (event.code === "auth_failed") {
    ctx.setAuthError({ message: event.message, credential_id: event.credential_id, provider: event.provider });
  }
  onDone?.();
}

/** Applies one stream event; returns undefined to keep reading, else the reconnect flag. */
function applyEvent(ctx: RunContext, event: SSEEventType, onDone?: () => void): boolean | undefined {
  const { buffer, activity } = ctx;
  switch (event.type) {
    case "stream_snapshot":
      restoreSnapshot(ctx, event);
      return undefined;
    case "text_delta":
      buffer.appendText(event.delta);
      activity.setStatus("Responding…");
      return undefined;
    case "reset_text":
      buffer.resetStreamingText();
      return undefined;
    case "status":
      activity.setStatus(typeof event.label === "string" && event.label.trim().length > 0 ? event.label : "Thinking…");
      return undefined;
    case "thinking_delta":
      buffer.appendThinking(event.delta);
      if (activeToolNames(ctx.toolEventsRef.current).length === 0) activity.setStatus("Thinking…");
      return undefined;
    case "tool_call":
      // Flush buffered text first so on-screen order matches the wire.
      buffer.flushPending();
      appendToolEvent(ctx, { id: event.id, phase: "call", name: event.name, payload: event.arguments }, true);
      return undefined;
    case "tool_result":
      buffer.flushPending();
      appendToolEvent(ctx, { id: event.id, phase: "result", name: event.name, payload: event.result }, true);
      return undefined;
    case "tool_progress":
      appendToolEvent(ctx, { id: event.id, phase: "progress", name: event.name, payload: event.text }, false);
      return undefined;
    case "done":
      return finishRun(ctx, onDone);
    case "error":
      failRun(ctx, event, onDone);
      return false;
  }
  return undefined;
}

async function consume(ctx: RunContext, iterable: AsyncIterable<string>, onDone?: () => void): Promise<boolean> {
  for await (const raw of iterable) {
    let event: SSEEventType;
    try {
      event = JSON.parse(raw) as SSEEventType;
    } catch {
      continue;
    }
    const reconnect = applyEvent(ctx, event, onDone);
    if (reconnect !== undefined) return reconnect;
  }
  return false;
}

function createRunController(deps: RunDeps) {
  const ctx: RunContext = {
    ...deps,
    buffer: createStreamingBuffer(deps.setStreamingContent, deps.setThinkingContent),
    activity: createRunActivity(),
    run: { abort: null, live: { busy: false, settledAt: 0 }, threadId: null, steerId: null },
  };
  const { buffer, activity, run } = ctx;

  const markSettled = (ctrl: AbortController | null) => {
    if (ctrl && run.abort !== ctrl) return;
    run.live = { busy: false, settledAt: Date.now() };
  };
  const begin = (threadId: string, quiet: boolean, label: string) => {
    run.abort?.abort();
    const ctrl = new AbortController();
    run.abort = ctrl;
    run.live.busy = true;
    run.threadId = threadId;
    buffer.reset();
    deps.setStreaming(true);
    deps.setToolEvents([]);
    deps.setError(null);
    deps.setAuthError(null);
    run.steerId = null;
    deps.setSteeredSegments([]);
    if (quiet) activity.close();
    else activity.open(label);
    return ctrl;
  };
  // Always release the gate, even when the stream closed without a terminal event.
  const settle = (ctrl: AbortController) => {
    deps.setStreaming(false);
    activity.close();
    markSettled(ctrl);
  };
  const follow = async (threadId: string, ctrl: AbortController, options?: StreamOptions, onDone?: () => void) => {
    let continuation = false;
    do {
      continuation = await consume(ctx, subscribeRun(threadId, ctrl.signal, options, continuation), onDone);
    } while (continuation);
  };

  const commands: UseSSECommands = {
    async start(threadId, message, options, attachments, channels, hotSinceSeq, messageMetadata, quietActivity = false) {
      const onDone = deps.onDoneRef.current;
      const ctrl = begin(threadId, quietActivity, "Sending…");
      try {
        // 202 = we own this turn; 409 = another tab does, so still subscribe to observe it.
        const submit = await submitRun(threadId, message, ctrl.signal, options, attachments, channels, hotSinceSeq, messageMetadata);
        await follow(threadId, ctrl, options, onDone);
        return { accepted: submit.accepted };
      } catch (err) {
        if ((err as Error).name !== "AbortError") deps.setError(String(err));
        return { accepted: false };
      } finally {
        settle(ctrl);
      }
    },
    // Sets `streaming` before the GET resolves so the UI gates a new POST immediately.
    async attach(threadId, quietActivity = false) {
      const onDone = deps.onDoneRef.current;
      const ctrl = begin(threadId, quietActivity, "Reconnecting…");
      try {
        await follow(threadId, ctrl, undefined, onDone);
      } catch (err) {
        if ((err as Error).name !== "AbortError") onDone?.();
      } finally {
        settle(ctrl);
      }
    },
    // Abort server-side, release local state now (the EventSource closes before the
    // server's terminal events arrive), then close the local stream. Content stays visible.
    stop() {
      if (run.threadId) {
        void api.threads.abortRun(run.threadId).catch(() => { /* server already idle */ });
      }
      buffer.flushPending();
      deps.setStreaming(false);
      activity.close();
      run.abort?.abort();
      markSettled(null);
      run.steerId = null;
      deps.onDoneRef.current?.();
    },
    isLive: () => run.live.busy,
    lastSettledAt: () => run.live.settledAt,
    dismissAuthError() {
      deps.setAuthError(null);
    },
    // The persisted message also supersedes any frozen steered segment.
    clearStreamingContent() {
      buffer.clearStreamingContent();
      deps.setSteeredSegments([]);
    },
    clearToolEvents() {
      deps.setToolEvents([]);
    },
    armSteeredContinuation(id) {
      run.steerId = id;
    },
    rollbackSteeredSegment(id) {
      if (run.steerId === id) run.steerId = null;
      deps.setSteeredSegments((segs) => {
        const match = segs.find((s) => s.id === id);
        if (!match) return segs;
        buffer.restoreStreamingContent(match.content);
        return segs.filter((s) => s.id !== id);
      });
    },
  };

  const dispose = () => {
    activity.close();
    buffer.cancelPendingFlush();
    run.abort?.abort();
  };
  return { commands, dispose };
}

// Single-transport agent run hook (ADR-0008): one POST to submit + one EventSource to subscribe.
export function useSSE(onDone?: () => void): UnifiedHookResult<UseSSEState, UseSSECommands> {
  const [streaming, setStreaming] = useState(false);
  const [streamingContent, setStreamingContent] = useState("");
  const [thinkingContent, setThinkingContent] = useState("");
  const [toolEvents, setToolEvents] = useState<ToolEvent[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [authError, setAuthError] = useState<AuthError>(null);
  const [steeredSegments, setSteeredSegments] = useState<SteeredSegment[]>([]);
  const toolEventsRef = useRef(toolEvents);
  toolEventsRef.current = toolEvents;
  // Each run keeps the onDone current when it started; stop() uses the latest.
  const onDoneRef = useRef(onDone);
  onDoneRef.current = onDone;
  const [{ commands, dispose }] = useState(() => createRunController({
    setStreaming,
    setStreamingContent,
    setThinkingContent,
    setToolEvents,
    setError,
    setAuthError,
    setSteeredSegments,
    toolEventsRef,
    onDoneRef,
  }));
  useEffect(() => dispose, [dispose]);

  const state: UseSSEState = {
    streaming,
    streamingContent,
    thinkingContent,
    toolEvents,
    error,
    authError,
    steeredSegments,
  };
  return { state, commands, ...state, ...commands };
}
