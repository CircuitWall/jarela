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

// ADR-0073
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
      onChunk?.(chunk);
      if (!isBulkOutput(chunk)) onActivity();
      if (forward) originalWriter?.(chunk);
    },
  };
}

function isBulkOutput(chunk: unknown): boolean {
  return !!chunk && typeof chunk === "object" && (chunk as { kind?: unknown }).kind === "output";
}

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

function isJsonObjectSchema(schema: unknown): schema is JsonObjectSchema {
  if (!schema || typeof schema !== "object") return false;
  const s = schema as JsonObjectSchema;
  if (s.type === "object") return true;
  return s.type === undefined && typeof s.properties === "object" && s.properties !== null;
}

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
  const integrationId = typeof integration === "string" && integration.length > 0 ? integration : undefined;
  const schema = (t as unknown as { schema: unknown }).schema;
  let extendedSchema: unknown = null;
  if (schema instanceof z.ZodObject) {
    extendedSchema = schema.extend(toolExecutionControls);
  } else if (isJsonObjectSchema(schema)) {
    extendedSchema = extendJsonObjectSchema(schema);
  }

  const wrappedFunc: WallclockedFunc = async (args, config) => {
    if (t.name === "invoke_tool") {
      return postProcessToolResult(t.name, await t.invoke(args, { ...(config as RunnableConfig | undefined), toolCall: undefined }));
    }
    try {
      const result = await invokeWithinControls(t, args, config);
      if (integrationId) observeToolOutcome(integrationId, { ok: true, result });
      return result;
    } catch (error) {
      if (integrationId) observeToolOutcome(integrationId, { ok: false, error });
      throw error;
    }
  };

  const rebuilt = tool(
    wrappedFunc as never,
    {
      name: t.name,
      description: t.description ?? "",
      schema: (extendedSchema ?? schema) as never,
      verboseParsingErrors: true,
    } as never,
  );
  return rebuilt as unknown as T;
}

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
  const context = (config as ControlsConfig)?.configurable;
  const asyncRun = readArg(args, "async_run") === true && context?.signal_continuation !== true;
  const streamOn = readStream(args) ?? getStreamDefault(t);
  const innerArgs = stripWrapperFields(args);

  if (context?.await_tool_settlement) {
    const result = await (t as unknown as Invokable).invoke(innerArgs, withActivityReset(config, () => {}, streamOn));
    return postProcessToolResult(t.name, result);
  }

  if (asyncRun) return runAsync(t, innerArgs, config, deadlineMs, streamOn);

  return runForeground(t, innerArgs, config, deadlineMs, streamOn);
}

function readArg(args: unknown, key: string): unknown {
  return args && typeof args === "object" ? (args as Record<string, unknown>)[key] : undefined;
}

function readDeadlineMs(args: unknown): number | null {
  const v = readArg(args, "deadline_ms");
  return typeof v === "number" && Number.isFinite(v) && v > 0 ? v : null;
}

function readStream(args: unknown): boolean | null {
  const v = readArg(args, "stream");
  return typeof v === "boolean" ? v : null;
}

type Invokable = { invoke: (a: unknown, c?: unknown) => Promise<unknown> };
type ControlsConfig = { configurable?: { thread_id?: unknown; signal_continuation?: boolean; await_tool_settlement?: boolean } } | undefined;

function stripWrapperFields(args: unknown): unknown {
  if (!args || typeof args !== "object") return args;
  const { deadline_ms: _d, async_run: _a, stream: _s, ...rest } = args as Record<string, unknown>;
  void _d; void _a; void _s;
  return rest;
}

function runAsync<T extends StructuredToolInterface>(
  t: T,
  innerArgs: unknown,
  config: unknown,
  deadlineMs: number,
  streamOn: boolean,
): string {
  const startedAt = Date.now();
  const context = (config as ControlsConfig)?.configurable;
  const tracked = startOwnedAsyncCall(t.name, context?.thread_id, context?.signal_continuation === true);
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
  const configForInner = withActivityReset(config, armTimer, streamOn, (chunk) => {
    const text = chunkText(chunk);
    if (text) appendAsyncProgress(key, text);
  });

  void (async () => {
    try {
      const result = await (t as unknown as Invokable).invoke(innerArgs, configForInner);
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

export const __DEFAULT_DEADLINE_MS = DEFAULT_DEADLINE_MS;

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
  const context = (config as ControlsConfig)?.configurable;

  let pendingText = "";
  let promotedKey: string | null = null;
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

  // ADR-0091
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
    if (finished) return;
    clearTimeout(timer);
    timer = setTimeout(() => {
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
    (timer as unknown as { unref?: () => void }).unref?.();
  };
  armTimer();
  const configForInner = withActivityReset(config, armTimer, streamOn, onChunk);

  const work = (t as unknown as Invokable).invoke(innerArgs, configForInner);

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
    const result = await Promise.race([work, timeoutPromise]);
    return postProcessToolResult(t.name, result);
  } finally {
    finished = true;
    clearTimeout(timer);
  }
}
