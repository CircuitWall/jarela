// Per-call wall-clock budgets and result envelopes for tools.
//
// Every registered tool is wrapped with a Promise.race against a timer
// the LLM controls via an injected `deadline_ms` schema field. When the
// timer fires first, the wrapped tool returns a structured timeout result
// to the agent instead of throwing — the turn continues, the agent gets a
// tool message saying "timed out", and can recover (retry differently,
// split the work, or move on).
//
// Why "agent self-set" instead of a global env knob: the right deadline
// is hugely context-dependent (a 5s budget for a memory_read is right;
// the same budget for `npm install` is absurd). The model knows what
// it's calling, so the model picks. The `deadline_ms` field on every
// tool's schema makes that picker explicit and self-documenting.
//
// Caveat: the underlying tool's promise is abandoned, not aborted. A
// network call or subprocess started by the tool keeps running until it
// settles into the void. Tools that own a long-lived resource (fetch,
// exec) should use the `deadline_ms` value themselves to drive their own
// abort signal — the wallclock wrapper is the backstop, not the only
// mechanism.
//
// Oversized successful results spill after the race resolves, so local
// serialization/hash/write time can extend elapsed time past deadline_ms.

import { z } from "zod";
import { tool, type StructuredToolInterface } from "@langchain/core/tools";
import type { RunnableConfig } from "@langchain/core/runnables";
import {
  startOwnedAsyncCall,
  appendAsyncProgress,
  completeAsyncCall,
  consumeAsyncResult,
  failAsyncCall,
} from "./async-results";
import { getStreamDefault } from "./tool-metadata";
import { postProcessToolResult, serializeToolResult } from "./result-refs";
import { observeToolOutcome } from "./credential-health-observer";
import { requestSystemSignalDispatch } from "@/lib/lifecycle/system-signals";

const DEFAULT_DEADLINE_MS = 120_000;

// Hard ceiling so a runaway `deadline_ms` from the LLM (or a typo of
// "10 minutes" as 100_000_000) can't park a single turn for hours. The
// operator can raise or lower this with JARELA_TOOL_MAX_DEADLINE_MS
// (integer milliseconds). Anything above the ceiling is clamped and a
// warning is logged once per call.
export const DEFAULT_MAX_DEADLINE_MS = 30 * 60 * 1000;

export function getMaxDeadlineMs(): number {
  const raw = process.env.JARELA_TOOL_MAX_DEADLINE_MS;
  if (!raw) return DEFAULT_MAX_DEADLINE_MS;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : DEFAULT_MAX_DEADLINE_MS;
}

const DEADLINE_DESCRIPTION =
  "Optional wall-clock budget for this tool call in milliseconds (default 120000, hard ceiling 1800000 / 30 min). " +
  "When the budget is exceeded a call that belongs to this conversation is moved to the background instead of " +
  "discarded: you get a key, the work keeps running, and you follow it with tool_result_get. " +
  "Pick a value that matches the expected duration (5000-15000 for fast local ops, 30000-90000 for " +
  "network/web calls, larger for shell commands that may build or install). " +
  "Values above the ceiling are clamped; use `async_run: true` when you already know the work is long.";

const ASYNC_RUN_DESCRIPTION =
  "Optional. Set true to fire this tool in the background and get back a job_id immediately instead of " +
  "waiting for the result. Use for long-running calls (large fetches, slow shell builds, test suites) when " +
  "you want to keep the conversation moving and stay free to answer follow-up questions. Follow progress " +
  "with tool_result_get (pass cursor and wait_ms) and retrieve the final result with the same key. " +
  "The original `deadline_ms` still applies — it just runs in the background.";

const STREAM_DESCRIPTION =
  "Optional. Controls whether this call's incremental progress (only " +
  "tools that report progress internally, e.g. claude_delegate, do this) " +
  "reaches the UI live as it runs. Omit this to use the tool's own " +
  "default. Set true to force a live trace for this call even on a tool " +
  "that's normally quiet, or false to silence one that normally streams " +
  "(e.g. a claude_delegate call whose intermediate steps you don't want " +
  "surfaced to the user this time).";

export const toolExecutionControls = {
  deadline_ms: z.number().int().positive().optional().describe(DEADLINE_DESCRIPTION),
  async_run: z.boolean().optional().describe(ASYNC_RUN_DESCRIPTION),
  stream: z.boolean().optional().describe(STREAM_DESCRIPTION),
};

interface WallclockedFunc {
  (args: Record<string, unknown>, config?: unknown): Promise<unknown>;
}

interface ConfigWithWriter {
  writer?: (chunk: unknown) => void;
  [k: string]: unknown;
}

/**
 * Wrap `config.writer` (LangGraph's custom-stream channel, see
 * reportToolProgress in lib/tools/filesystem/workspace-context.ts) so that any call a
 * tool makes to report progress also resets an activity timer, before
 * forwarding the chunk to the caller's own writer unchanged. This is the
 * generic hook that lets ANY tool's wall-clock budget become idle-based
 * ("reset on activity") just by adopting reportToolProgress — the wrapper
 * doesn't know or care which tool is doing it. See ADR-0073.
 *
 * Chunks tagged `kind: "output"` (reportToolOutput — stdout, stderr, file
 * deltas) are forwarded and observed but never reset the budget: a chatty
 * process is alive, not necessarily progressing.
 */
function withActivityReset(
  config: unknown,
  onActivity: () => void,
  forward: boolean,
  onChunk?: (chunk: unknown) => void,
): unknown {
  const c = config as ConfigWithWriter | undefined;
  const originalWriter = c?.writer;
  return {
    ...(c ?? {}),
    writer: (chunk: unknown) => {
      // Observation happens even when streaming is off for this call — a
      // background job must be able to follow a call the user asked to keep
      // quiet in the transcript.
      onChunk?.(chunk);
      if (!isBulkOutput(chunk)) {
        // Activity always resets the idle timer, even when streaming is off
        // for this call — "don't show it live" shouldn't also mean "treat
        // the tool as stalled".
        onActivity();
      }
      if (forward) originalWriter?.(chunk);
    },
  };
}

function isBulkOutput(chunk: unknown): boolean {
  return !!chunk && typeof chunk === "object" && (chunk as { kind?: unknown }).kind === "output";
}

/** Text a progress/output chunk contributes to a followed call's window. */
function chunkText(chunk: unknown): string {
  if (typeof chunk === "string") return chunk;
  if (!chunk || typeof chunk !== "object") return "";
  const text = (chunk as { text?: unknown }).text;
  if (typeof text !== "string" || text.length === 0) return "";
  return isBulkOutput(chunk) ? text : `${text}\n`;
}

interface JsonObjectSchema {
  type?: string;
  properties?: Record<string, unknown>;
  [k: string]: unknown;
}

// A JSON-Schema tool (external .cjs tools, MCP tools) is "object-shaped"
// when it declares `type: "object"`, or omits `type` but already has a
// `properties` map (some MCP servers drop the redundant `type`). Anything
// else (arrays, primitives, `false`/`true` boolean schemas) isn't a shape
// we can merge properties into.
function isJsonObjectSchema(schema: unknown): schema is JsonObjectSchema {
  if (!schema || typeof schema !== "object") return false;
  const s = schema as JsonObjectSchema;
  if (s.type === "object") return true;
  return s.type === undefined && typeof s.properties === "object" && s.properties !== null;
}

// Merge the three wrapper properties into an existing JSON Schema object.
// Deliberately does not touch `required` (all three are optional) or
// `additionalProperties` — adding the keys to `properties` is enough for
// `additionalProperties: false` to keep admitting them while still
// rejecting genuinely unknown properties.
function extendJsonObjectSchema(schema: JsonObjectSchema): JsonObjectSchema {
  return {
    ...schema,
    properties: {
      ...(schema.properties ?? {}),
      deadline_ms: { type: "number", description: DEADLINE_DESCRIPTION },
      async_run: { type: "boolean", description: ASYNC_RUN_DESCRIPTION },
      stream: { type: "boolean", description: STREAM_DESCRIPTION },
    },
  };
}

export function wrapWithWallclock<T extends StructuredToolInterface>(t: T): T;
export function wrapWithWallclock<T extends StructuredToolInterface>(t: T, integration: string | undefined): T;
export function wrapWithWallclock<T extends StructuredToolInterface>(t: T, integration?: unknown): T {
  // `Array.map(wrapWithWallclock)` passes (value, index, array) — only an
  // actual string id names an integration; an index is not one.
  const integrationId = typeof integration === "string" && integration.length > 0 ? integration : undefined;
  // Zod-object schemas (every built-in tool) get `.extend()`. Plain
  // JSON-Schema object schemas (every external .cjs tool, every MCP
  // tool — neither speaks Zod) get the same three properties merged in
  // by hand. Anything else (ZodString, a JSON schema that isn't an
  // object type, …) passes through unchanged — those tools still get the
  // wallclock race, just with the silent default budget, since there's
  // no schema shape to advertise deadline_ms/async_run/stream through.
  const schema = (t as unknown as { schema: unknown }).schema;
  let extendedSchema: unknown = null;
  if (schema instanceof z.ZodObject) {
    extendedSchema = schema.extend(toolExecutionControls);
  } else if (isJsonObjectSchema(schema)) {
    extendedSchema = extendJsonObjectSchema(schema);
  }

  const wrappedFunc: WallclockedFunc = async (args, config) => {
    // The target owns execution controls; a second race would abandon valid
    // long-running calls and lose their background receipt.
    if (t.name === "invoke_tool") {
      return postProcessToolResult(t.name, await t.invoke(args, { ...(config as RunnableConfig | undefined), toolCall: undefined }));
    }
    // Observe the credential evidence once around the whole invocation: a
    // non-receipt success clears an invalid record, and a thrown auth failure
    // is recorded before the caller sees the error. The observer is
    // fail-open and never modifies the result.
    try {
      const result = await invokeWithinControls(t, args, config);
      if (integrationId) observeToolOutcome(integrationId, { ok: true, result });
      return result;
    } catch (error) {
      if (integrationId) observeToolOutcome(integrationId, { ok: false, error });
      throw error;
    }
  };

  // Rebuild via the public `tool()` factory so we don't depend on
  // internal field shapes of the StructuredTool class. The new tool
  // keeps the original's name and description, swaps in the extended
  // schema, and routes invocation through wrappedFunc.
  const rebuilt = tool(
    wrappedFunc as never,
    {
      name: t.name,
      description: t.description ?? "",
      schema: (extendedSchema ?? schema) as never,
      // Every MCP/external tool is JSON-Schema-validated (not zod), and
      // @langchain/core only appends the underlying ajv error detail
      // (field path, expected type, received) when this is set — otherwise
      // a bad call just gets "did not match expected schema" with nothing
      // for the agent to act on.
      verboseParsingErrors: true,
    } as never,
  );
  return rebuilt as unknown as T;
}

/**
 * Deadline/async/stream dispatch for one invocation, factored out of the
 * wrapper so credential observation can wrap every path (foreground, async
 * handoff, coordinator-owned settlement) without duplicating it.
 */
async function invokeWithinControls<T extends StructuredToolInterface>(
  t: T,
  args: Record<string, unknown>,
  config: unknown,
): Promise<unknown> {
  const requested = readDeadlineMs(args) ?? DEFAULT_DEADLINE_MS;
  const ceiling = getMaxDeadlineMs();
  const deadlineMs = Math.min(requested, ceiling);
  if (requested > ceiling) {
    console.warn(
      `[wallclock] tool="${t.name}" requested deadline_ms=${requested} exceeds ceiling ${ceiling}; clamped. ` +
      `Use async_run: true for work that genuinely needs more, or raise JARELA_TOOL_MAX_DEADLINE_MS.`,
    );
  }
  const completionRead = (config as { configurable?: { signal_continuation?: boolean } } | undefined)?.configurable?.signal_continuation === true;
  const asyncRun = readAsyncRun(args) && !completionRead;
  const streamOn = readStream(args) ?? getStreamDefault(t);
  const innerArgs = stripWrapperFields(args);

  if ((config as { configurable?: { await_tool_settlement?: boolean } } | undefined)?.configurable?.await_tool_settlement) {
    // The workflow coordinator bounds the response, but must retain ownership
    // of the underlying call rather than an early timeout/background receipt.
    const result = await (t as unknown as { invoke: (a: unknown, c?: unknown) => Promise<unknown> })
      .invoke(innerArgs, withActivityReset(config, () => {}, streamOn));
    return postProcessToolResult(t.name, result);
  }

  if (asyncRun) {
    return runAsync(t, innerArgs, config, deadlineMs, streamOn);
  }

  return runForeground(t, innerArgs, config, deadlineMs, streamOn);
}

function readDeadlineMs(args: Record<string, unknown> | unknown): number | null {
  if (!args || typeof args !== "object") return null;
  const v = (args as Record<string, unknown>).deadline_ms;
  return typeof v === "number" && Number.isFinite(v) && v > 0 ? v : null;
}

function readAsyncRun(args: Record<string, unknown> | unknown): boolean {
  if (!args || typeof args !== "object") return false;
  return (args as Record<string, unknown>).async_run === true;
}

// null means "not specified by the caller" so wrappedFunc can fall back
// to the tool's own default.
function readStream(args: Record<string, unknown> | unknown): boolean | null {
  if (!args || typeof args !== "object") return null;
  const v = (args as Record<string, unknown>).stream;
  return typeof v === "boolean" ? v : null;
}

function stripWrapperFields(args: Record<string, unknown> | unknown): Record<string, unknown> | unknown {
  if (!args || typeof args !== "object") return args;
  const { deadline_ms: _d, async_run: _a, stream: _s, ...rest } = args as Record<string, unknown>;
  void _d; void _a; void _s;
  return rest;
}

/**
 * Fire the tool detached and return a pointer the agent can poll via
 * `tool_result_get`. The same `deadline_ms` still applies — when the
 * timer wins, the slot is marked errored with a timeout message.
 */
function runAsync<T extends StructuredToolInterface>(
  t: T,
  innerArgs: unknown,
  config: unknown,
  deadlineMs: number,
  streamOn: boolean,
): string {
  const startedAt = Date.now();
  const context = (config as { configurable?: { thread_id?: unknown; signal_continuation?: boolean } } | undefined)?.configurable;
  const threadId = context?.thread_id;
  const tracked = startOwnedAsyncCall(t.name, threadId, context?.signal_continuation === true);
  const key = tracked.key;
  const operationId = tracked.owned ? key : null;

  let settled = false;
  let timer!: ReturnType<typeof setTimeout>;
  const armTimer = () => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      failAsyncCall(
        key,
        `Tool "${t.name}" exceeded its background wall-clock budget of ${deadlineMs}ms. ` +
          "The underlying operation may still be running but its result is discarded.",
          "background_tool.timed_out",
      );
          if (operationId) requestSystemSignalDispatch();
    }, deadlineMs);
    (timer as unknown as { unref?: () => void }).unref?.();
  };
  armTimer();
  // Same idle-reset hook as the sync path — a config.writer() call from
  // inside the tool (reportToolProgress) proves it's still active. Output
  // chunks are also parked on the record so the call can be followed while
  // it runs.
  const configForInner = withActivityReset(config, armTimer, streamOn, (chunk) => {
    const text = chunkText(chunk);
    if (text) appendAsyncProgress(key, text);
  });

  void (async () => {
    try {
      const work = (t as unknown as { invoke: (a: unknown, c?: unknown) => Promise<unknown> })
        .invoke(innerArgs, configForInner);
      const result = await work;
      if (settled) return;
      const processed = operationId ? serializeToolResult(result) : await postProcessToolResult(t.name, result);
      if (settled) return;
      completeAsyncCall(key, processed);
      settled = true;
      clearTimeout(timer);
      if (operationId) requestSystemSignalDispatch();
    } catch (err) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { failAsyncCall(key, err); }
      catch (error) { console.error("[system-signals] durable background error persistence failed", error); }
      if (operationId) requestSystemSignalDispatch();
    }
  })();

  return JSON.stringify({
    ok: true,
    async: true,
    key,
    tool: t.name,
    started_at: startedAt,
    deadline_ms: deadlineMs,
    hint:
      `Follow it with tool_result_get(key="${key}") — pass wait_ms to wait for new output and the previous ` +
      "next_offset as cursor to read only what changed. The final result uses the same key.",
  });
}

/** Exposed for the tests. */
export const __DEFAULT_DEADLINE_MS = DEFAULT_DEADLINE_MS;

/**
 * Foreground path: race the call against its idle budget, and move it to the
 * background when it outlives that budget instead of discarding the work.
 */
async function runForeground<T extends StructuredToolInterface>(
  t: T,
  innerArgs: unknown,
  config: unknown,
  deadlineMs: number,
  streamOn: boolean,
): Promise<unknown> {
  let timer!: ReturnType<typeof setTimeout>;
  let resolveTimeout!: (v: string) => void;
  const timeoutPromise = new Promise<string>((resolve) => { resolveTimeout = resolve; });
  const startedAt = Date.now();
  const context = (config as { configurable?: { thread_id?: unknown; signal_continuation?: boolean } } | undefined)?.configurable;

  // Output seen before a promotion primes the record's window, so the agent
  // does not lose the part of the run that happened on the clock.
  let pendingText = "";
  let promotedKey: string | null = null;
  // A detached child (for example an agent session turn that outlives the tool
  // call) can keep reporting progress after this call settled. That progress
  // must not arm a new timer: promote() would persist a second, unsettled
  // background operation for a call that already returned its result.
  let finished = false;
  const onChunk = (chunk: unknown) => {
    const text = chunkText(chunk);
    if (!text) return;
    if (promotedKey) appendAsyncProgress(promotedKey, text);
    else {
      pendingText += text;
      if (pendingText.length > 16 * 1024) pendingText = pendingText.slice(-16 * 1024);
    }
  };

  /**
   * A call that outlives its budget is moved to the background instead of
   * being discarded. The in-flight promise keeps running, its outcome is
   * still durably recorded, and the turn gets a receipt it can follow with
   * `tool_result_get`. Promotion needs an owning thread: without one there
   * is nobody to wake and no durable receipt, so the old timeout result is
   * returned unchanged.
   *
   * Intent ordering (ADR-0091): every other async producer persists the
   * operation row *before* starting external work. A promoted call is
   * already in flight, so the row records that fact (`promoted`,
   * `started_at`) instead of implying the work began at promotion time. A
   * crash in that window leaves no operation row — the unanswered tool call
   * in the transcript is the only trace, and nothing replays it.
   */
  const promote = (): string | null => {
    const threadId = context?.thread_id;
    if (typeof threadId !== "string" || !threadId) return null;
    let tracked: { key: string; owned: boolean };
    try {
      tracked = startOwnedAsyncCall(t.name, threadId, context?.signal_continuation === true, {
        promoted: true,
        started_at: startedAt,
        deadline_ms: deadlineMs,
      });
    } catch (error) {
      // Intent persistence failed (for example the operation backlog is
      // full). Keep the old receipt rather than hanging the turn on a
      // timer callback that threw.
      console.error("[wallclock] background promotion failed; returning the timeout receipt", { tool: t.name, error });
      return null;
    }
    if (!tracked.owned) {
      consumeAsyncResult(tracked.key);
      return null;
    }
    promotedKey = tracked.key;
    if (pendingText) appendAsyncProgress(tracked.key, pendingText);
    pendingText = "";
    return tracked.key;
  };

  const armTimer = () => {
    // Late progress from a detached child cannot promote a finished call.
    if (finished) return;
    clearTimeout(timer);
    timer = setTimeout(() => {
      // The call may have settled after this callback was queued; a promotion
      // now would create an operation row nothing ever completes.
      if (finished) return;
      const key = promote();
      if (!key) {
        resolveTimeout(JSON.stringify({
          ok: false,
          error_code: "tool_timeout",
          message:
            `Tool "${t.name}" exceeded its wall-clock budget of ${deadlineMs}ms. ` +
            `The call was abandoned; the underlying operation may still be running in the background. ` +
            `Recover by trying a different approach, splitting the work, or moving on — do not retry the same call with the same arguments.`,
          deadline_ms: deadlineMs,
        }));
        return;
      }
      resolveTimeout(JSON.stringify({
        ok: true,
        backgrounded: true,
        job_id: key,
        key,
        tool: t.name,
        started_at: startedAt,
        deadline_ms: deadlineMs,
        message:
          `Tool "${t.name}" exceeded its wall-clock budget of ${deadlineMs}ms and was moved to the background. ` +
          "It is still running. Do not repeat it. Follow it with tool_result_get(key, cursor, wait_ms) to read " +
          "progress — pass the previous next_offset as cursor to see only new output — or arm schedule_wakeup " +
          "to be nudged later. The final result uses the same key.",
      }));
    }, deadlineMs);
    // Don't keep the event loop alive purely for a timeout race.
    (timer as unknown as { unref?: () => void }).unref?.();
  };
  armTimer();
  // Any config.writer() call from inside the tool (reportToolProgress)
  // proves it's still active — reset the budget instead of abandoning it.
  const configForInner = withActivityReset(config, armTimer, streamOn, onChunk);

  const work = (t as unknown as { invoke: (a: unknown, c?: unknown) => Promise<unknown> }).invoke(innerArgs, configForInner);

  // Settlement for a call that was promoted after the wrapper returned.
  // Without a promotion this handler is inert: the race below already
  // returned the real result (or the real rejection).
  void work.then(
    async (result) => {
      if (!promotedKey) return;
      const key = promotedKey;
      try {
        completeAsyncCall(key, await postProcessToolResult(t.name, result));
      } catch (err) {
        failAsyncCall(key, err);
      } finally {
        requestSystemSignalDispatch();
      }
    },
    (err) => {
      if (!promotedKey) return;
      failAsyncCall(promotedKey, err);
      requestSystemSignalDispatch();
    },
  );

  try {
    // Cast: invoke accepts a typed input matching the original schema,
    // but the wrapper is generic over all tools.
    const result = await Promise.race([work, timeoutPromise]);
    return postProcessToolResult(t.name, result);
  } finally {
    finished = true;
    clearTimeout(timer);
  }
}
