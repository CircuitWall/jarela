import { z } from "zod";
import { randomUUID } from "node:crypto";
import { isLoopbackRequest } from "@/lib/auth/access";
import {
  completeBrowserCommandLog,
  createBrowserCommandLog,
  getBrowserCommandLog,
  listBrowserCommandLogs,
  markBrowserCommandRunning,
  markBrowserCommandProgress,
} from "@/lib/stores/browser-command-log";
import { clearForegroundTabPresence, setForegroundTabPresence } from "@/lib/api/foreground-presence";
import { isAmbientContextEnabled } from "@/lib/stores/app-settings";

export const MAX_QUEUE_DEPTH = 32;

export const MAX_COMMAND_TIMEOUT_MS = 120_000;

export const DEFAULT_COMMAND_TIMEOUT_MS = 30_000;

export const POLL_WAIT_MS = 25_000;

export const EXTENSION_LIVENESS_WINDOW_MS = 75_000;

export const ScrollTo = z.enum(["top", "bottom", "into-view"]);
export const ScreenshotFormat = z.enum(["png", "jpeg"]);
export const ExtractFormat = z.enum(["text", "html", "outerHTML"]);

export const BROWSER_PROTOCOL_VERSION = 3;

// Locators resolve against the live DOM at execution time (ADR-0123 D1).
const LocatorShape = {
  selector: z.string().min(1).max(2000).optional(),
  ref: z.number().int().min(0).optional(),
  role: z.string().min(1).max(60).optional(),
  name: z.string().min(1).max(200).optional(),
};

const FillFieldsShape = z
  .array(z.object({
    ...LocatorShape,
    value: z.string().max(50_000),
  }))
  .min(1)
  .max(25);

export const NavigateTo = z.enum(["back", "forward", "reload"]);
export const WaitFor = z.enum(["selector", "text", "url", "idle", "time"]);

const NavigateCommandShape = z.object({
  type: z.literal("navigate"),
  url: z.string().url().optional(),
  to: NavigateTo.optional(),
  wait_for_selector: z.string().min(1).max(2000).optional(),
  auto_snapshot: z.boolean().optional(),
});
const ClickCommandShape = z.object({
  type: z.literal("click"),
  ...LocatorShape,
  auto_snapshot: z.boolean().optional(),
});
const FillCommandShape = z.object({
  type: z.literal("fill"),
  ...LocatorShape,
  value: z.string().max(50_000),
  submit: z.boolean().optional(),
  auto_snapshot: z.boolean().optional(),
});
const PressCommandShape = z.object({
  type: z.literal("press"),
  ...LocatorShape,
  key: z.string().min(1).max(80),
  auto_snapshot: z.boolean().optional(),
});
const FillManyCommandShape = z.object({
  type: z.literal("fill_many"),
  fields: FillFieldsShape,
  submit_selector: z.string().min(1).max(2000).optional(),
  submit_ref: z.number().int().min(0).optional(),
  auto_snapshot: z.boolean().optional(),
});
const WaitCommandShape = z.object({
  type: z.literal("wait"),
  for: WaitFor,
  selector: z.string().min(1).max(2000).optional(),
  text: z.string().min(1).max(2000).optional(),
  url: z.string().min(1).max(2000).optional(),
  quiet_ms: z.number().int().positive().max(10_000).optional(),
  timeout_ms: z.number().int().positive().max(MAX_COMMAND_TIMEOUT_MS).optional(),
});

const BatchExpectShape = z.object({
  selector: z.string().min(1).max(2000).optional(),
  text: z.string().min(1).max(2000).optional(),
  url: z.string().min(1).max(2000).optional(),
  idle: z.boolean().optional(),
  timeout_ms: z.number().int().positive().max(MAX_COMMAND_TIMEOUT_MS).optional(),
});

export const BatchStepShape = z.object({
  action: z.enum(["navigate", "click", "fill", "fill_many", "scroll", "press", "wait"]),
  ...LocatorShape,
  url: z.string().url().optional(),
  to: z.union([NavigateTo, ScrollTo]).optional(),
  value: z.string().max(50_000).optional(),
  submit: z.boolean().optional(),
  fields: FillFieldsShape.optional(),
  submit_selector: z.string().min(1).max(2000).optional(),
  key: z.string().min(1).max(80).optional(),
  for: WaitFor.optional(),
  text: z.string().min(1).max(2000).optional(),
  timeout_ms: z.number().int().positive().max(MAX_COMMAND_TIMEOUT_MS).optional(),
  expect: BatchExpectShape.optional(),
});

const BatchCommandShape = z.object({
  type: z.literal("batch"),
  steps: z.array(BatchStepShape).min(1).max(20),
  auto_snapshot: z.boolean().optional(),
});
const ScrollCommandShape = z.object({
  type: z.literal("scroll"),
  selector: z.string().min(1).max(2000).optional(),
  to: ScrollTo,
});
const ScreenshotCommandShape = z.object({
  type: z.literal("screenshot"),
  selector: z.string().min(1).max(2000).optional(),
  format: ScreenshotFormat.default("png"),
  full_page: z.boolean().optional(),
});
const ExtractCommandShape = z.object({
  type: z.literal("extract"),
  selector: z.string().min(1).max(2000).optional(),
  format: ExtractFormat.default("text"),
  max_chars: z.number().int().positive().max(200_000).optional(),
  offset: z.number().int().min(0).optional(),
});

export const SnapshotFilter = z.enum(["interactive", "text", "all"]);

const SnapshotCommandShape = z.object({
  type: z.literal("snapshot"),
  max_items: z.number().int().positive().max(300).optional(),
  include_hidden: z.boolean().optional(),
  filter: SnapshotFilter.optional(),
  depth: z.number().int().positive().max(40).optional(),
  ref: z.number().int().min(0).optional(),
  max_chars: z.number().int().positive().max(200_000).optional(),
});

const TabsCommandShape = z.object({
  type: z.literal("tabs"),
  include_unusable: z.boolean().optional(),
});

const ActivateTabCommandShape = z.object({
  type: z.literal("activate_tab"),
  tab_id: z.number().int().positive(),
});

const BooleanQueryShape = z.enum(["true", "false"]).transform((value) => value === "true");

const BrowserTabsQueryShape = z.object({
  include_unusable: BooleanQueryShape.optional(),
  timeout_ms: z.coerce.number().int().positive().max(MAX_COMMAND_TIMEOUT_MS).optional(),
});

const BrowserActivateBodyShape = z.object({
  tab_id: z.number().int().positive(),
  timeout_ms: z.number().int().positive().max(MAX_COMMAND_TIMEOUT_MS).optional(),
});

const BrowserHistoryQueryShape = z.object({
  limit: z.coerce.number().int().positive().max(200).optional(),
});

const BrowserRetryBodyShape = z.object({
  cmd_id: z.string().min(1).max(128),
  timeout_ms: z.number().int().positive().max(MAX_COMMAND_TIMEOUT_MS).optional(),
});

const BrowserProgressBodyShape = z.object({
  cmd_id: z.string().min(1).max(128),
  phase: z.string().min(1).max(80),
});

const BrowserForegroundBodyShape = z.object({
  url: z.string().url().max(4000),
  title: z.string().max(500).optional(),
  host: z.string().max(300).optional(),
  tab_id: z.number().int().positive().optional(),
  recorded_at: z.number().int().nonnegative().optional(),
});

const CommandShape = z.discriminatedUnion("type", [
  NavigateCommandShape,
  ClickCommandShape,
  FillCommandShape,
  FillManyCommandShape,
  PressCommandShape,
  ScrollCommandShape,
  WaitCommandShape,
  BatchCommandShape,
  ScreenshotCommandShape,
  ExtractCommandShape,
  SnapshotCommandShape,
  TabsCommandShape,
  ActivateTabCommandShape,
]);

export type BrowserCommandPayload = z.infer<typeof CommandShape>;
export type BrowserCommand = BrowserCommandPayload & {
  cmd_id: string;
  timeout_ms: number;
  enqueued_at: number;
};

const ResultBodyShape = z.object({
  cmd_id: z.string().min(1).max(128),
  ok: z.boolean(),
  data: z.unknown().optional(),
  error: z.string().max(4000).optional(),
});

export type BrowserResult =
  | { cmd_id: string; ok: true; data: unknown }
  | { cmd_id: string; ok: false; error: string; data?: unknown };

interface PendingEntry {
  command: BrowserCommand;
  resolve: (r: BrowserResult) => void;
  expiry: ReturnType<typeof setTimeout>;
  picked: boolean;
  pickedAt: number | null;
}

const queue: PendingEntry[] = [];
const byId = new Map<string, PendingEntry>();

const pollWaiters: Array<(c: BrowserCommand | null) => void> = [];

let lastPollAt = 0;
let pollerWaiting = 0;
let lastExtensionProtocol: number | null = null;
let lastExtensionVersion: string | null = null;

export interface ExtensionStatus {
  connected: boolean;
  pollerWaiting: number;
  lastSeenMs: number;            // ms since the last `/poll` hit, or -1 if never
  pendingCommands: number;
  liveness_window_ms: number;
  protocol: number | null;
  protocol_expected: number;
  protocol_mismatch: boolean;
  version: string | null;
}

export function getExtensionStatus(): ExtensionStatus {
  const sinceLast = lastPollAt === 0 ? -1 : Date.now() - lastPollAt;
  const connected = pollerWaiting > 0 || (sinceLast >= 0 && sinceLast < EXTENSION_LIVENESS_WINDOW_MS);
  return {
    connected,
    pollerWaiting,
    lastSeenMs: sinceLast,
    pendingCommands: queue.length,
    liveness_window_ms: EXTENSION_LIVENESS_WINDOW_MS,
    protocol: lastExtensionProtocol,
    protocol_expected: BROWSER_PROTOCOL_VERSION,
    protocol_mismatch: lastExtensionProtocol !== BROWSER_PROTOCOL_VERSION,
    version: lastExtensionVersion,
  };
}

export function recordExtensionHandshake(protocol: unknown, version: unknown): void {
  lastExtensionProtocol =
    typeof protocol === "number" && Number.isFinite(protocol) ? Math.floor(protocol) : null;
  lastExtensionVersion = typeof version === "string" ? version.slice(0, 40) : null;
}

export function extensionMismatchHint(): string | null {
  if (lastPollAt === 0) return null;
  if (lastExtensionProtocol === BROWSER_PROTOCOL_VERSION) return null;
  const reported = lastExtensionProtocol === null ? "no protocol" : `protocol ${lastExtensionProtocol}`;
  const build = lastExtensionVersion ? ` (build ${lastExtensionVersion})` : "";
  return (
    `the extension reports ${reported}${build} but this server expects protocol ${BROWSER_PROTOCOL_VERSION}: ` +
    `reload it at edge://extensions or chrome://extensions and retry`
  );
}

export function _resetExtensionStatus(): void {
  lastPollAt = 0;
  pollerWaiting = 0;
  lastExtensionProtocol = null;
  lastExtensionVersion = null;
}

export function _markExtensionSeen(at: number = Date.now()): void {
  lastPollAt = at;
}

function findUnpicked(): PendingEntry | null {
  return queue.find((e) => !e.picked) ?? null;
}

function markPicked(e: PendingEntry): BrowserCommand {
  e.picked = true;
  e.pickedAt = Date.now();
  try { markBrowserCommandRunning(e.command.cmd_id); } catch { /* best-effort */ }
  return e.command;
}

function dispatchToNextWaiter(): void {
  if (pollWaiters.length === 0) return;
  const e = findUnpicked();
  if (!e) return;
  const waiter = pollWaiters.shift()!;
  waiter(markPicked(e));
}

function timeoutMessage(entry: PendingEntry, requested: number): string {
  if (!entry.picked) {
    return (
      `command timed out after ${requested}ms before the browser extension picked it up. ` +
      `Open Chrome, click the Jarela toolbar icon to wake the extension, then retry.`
    );
  }
  const pickedAgo = entry.pickedAt ? Date.now() - entry.pickedAt : requested;
  const log = getBrowserCommandLog(entry.command.cmd_id);
  const phase = log?.last_phase ? ` Last known phase: ${log.last_phase}.` : "";
  return (
    `command timed out after ${requested}ms; the browser extension picked it up ${Math.round(pickedAgo / 1000)}s ago but did not return a result. ` +
    `Check the target tab for a Jarela approval prompt, a stuck page load, or a blocked browser action, then retry.` +
    phase
  );
}

function removeEntry(cmdId: string): void {
  const idx = queue.findIndex((e) => e.command.cmd_id === cmdId);
  if (idx >= 0) queue.splice(idx, 1);
  byId.delete(cmdId);
}

export const EXTENSION_RECONNECT_GRACE_MS = 20_000;

async function waitForExtensionConnection(ms: number): Promise<boolean> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (getExtensionStatus().connected) return true;
    await new Promise((r) => setTimeout(r, 500));
  }
  return getExtensionStatus().connected;
}

export function enqueueCommand(
  payload: BrowserCommandPayload,
  opts?: { timeout_ms?: number },
): { cmd_id: string; promise: Promise<BrowserResult> } {
  if (queue.length >= MAX_QUEUE_DEPTH) {
    return {
      cmd_id: "",
      promise: Promise.resolve({
        cmd_id: "",
        ok: false,
        error: `browser command queue full (>${MAX_QUEUE_DEPTH} pending). Wait for prior commands to finish, or check that the Jarela browser extension is connected.`,
      }),
    };
  }
  const status = getExtensionStatus();
  if (!status.connected) {
    const cmd_id = randomUUID();
    const seenHint =
      status.lastSeenMs < 0
        ? "no poll has arrived on this server since it started"
        : `last poll was ${Math.round(status.lastSeenMs / 1000)}s ago`;
    if (status.lastSeenMs >= 0) {
      return {
        cmd_id,
        promise: (async () => {
          if (await waitForExtensionConnection(EXTENSION_RECONNECT_GRACE_MS)) {
            return enqueueCommand(payload, opts).promise;
          }
          return {
            cmd_id,
            ok: false as const,
            error:
              `Jarela browser extension did not reconnect within ${Math.round(EXTENSION_RECONNECT_GRACE_MS / 1000)}s ` +
              `(${seenHint}). Ask the user to open the browser, click the Jarela toolbar icon to wake the extension, ` +
              `then retry once.`,
          };
        })(),
      };
    }
    return {
      cmd_id,
      promise: Promise.resolve({
        cmd_id,
        ok: false,
        error:
          `Jarela browser extension is not connected (${seenHint}). ` +
          `If the browser is open, click the Jarela toolbar icon to wake the extension, ` +
          `then retry the command.`,
      }),
    };
  }
  const cmd_id = randomUUID();
  const requested = Math.max(1_000, Math.min(MAX_COMMAND_TIMEOUT_MS, opts?.timeout_ms ?? DEFAULT_COMMAND_TIMEOUT_MS));
  const command: BrowserCommand = {
    cmd_id,
    timeout_ms: requested,
    enqueued_at: Date.now(),
    ...payload,
  };
  try { createBrowserCommandLog(cmd_id, payload); } catch (err) { console.warn("[jarela/browser] failed to log command enqueue:", err); }
  let resolveOuter!: (r: BrowserResult) => void;
  const promise = new Promise<BrowserResult>((res) => { resolveOuter = res; });
  const expiry = setTimeout(() => {
    if (byId.has(cmd_id)) {
      const entry = byId.get(cmd_id)!;
      const error = timeoutMessage(entry, requested);
      removeEntry(cmd_id);
      try { completeBrowserCommandLog(cmd_id, { ok: false, error }); } catch { /* best-effort */ }
      resolveOuter({ cmd_id, ok: false, error });
    }
  }, requested);
  const entry: PendingEntry = { command, resolve: resolveOuter, expiry, picked: false, pickedAt: null };
  queue.push(entry);
  byId.set(cmd_id, entry);
  dispatchToNextWaiter();
  return { cmd_id, promise };
}

export function pollNextCommand(waitMs: number = POLL_WAIT_MS): Promise<BrowserCommand | null> {
  const e = findUnpicked();
  if (e) return Promise.resolve(markPicked(e));
  return new Promise((resolve) => {
    let settled = false;
    pollerWaiting += 1;
    const settle = (v: BrowserCommand | null) => {
      if (settled) return;
      settled = true;
      pollerWaiting = Math.max(0, pollerWaiting - 1);
      const idx = pollWaiters.indexOf(wrapped);
      if (idx >= 0) pollWaiters.splice(idx, 1);
      resolve(v);
    };
    const wrapped = (c: BrowserCommand | null) => settle(c);
    pollWaiters.push(wrapped);
    setTimeout(() => settle(null), Math.max(100, waitMs));
  });
}

export function submitResult(result: BrowserResult): { matched: boolean } {
  const entry = byId.get(result.cmd_id);
  if (!entry) return { matched: false };
  clearTimeout(entry.expiry);
  removeEntry(result.cmd_id);
  try { completeBrowserCommandLog(result.cmd_id, result); } catch { /* best-effort */ }
  entry.resolve(result);
  return { matched: true };
}

export function _resetQueue(): void {
  for (const e of queue) {
    clearTimeout(e.expiry);
    e.resolve({ cmd_id: e.command.cmd_id, ok: false, error: "queue reset" });
  }
  queue.length = 0;
  byId.clear();
  for (const w of pollWaiters.splice(0)) w(null);
}

export function _queueDepth(): number {
  return queue.length;
}

function jsonResponse(body: unknown, status = 200): Response {
  return Response.json(body, { status });
}

function loopbackForbidden(): Response {
  return jsonResponse({ error: "loopback only" }, 403);
}

function badRequest(msg: string): Response {
  return jsonResponse({ error: msg }, 400);
}

async function parseJsonBody<T extends z.ZodTypeAny>(
  req: Request,
  shape: T,
  fallback: string,
): Promise<z.infer<T> | Response> {
  let raw: unknown;
  try {
    raw = await req.json();
  } catch {
    return badRequest("Request body must be valid JSON");
  }
  const parsed = shape.safeParse(raw);
  if (!parsed.success) return badRequest(parsed.error.issues[0]?.message ?? fallback);
  return parsed.data;
}

async function awaitBrowserCommand(payload: BrowserCommandPayload, timeout_ms: number | undefined): Promise<Response> {
  const { promise } = enqueueCommand(payload, { timeout_ms });
  const result = await promise;
  if (!result.ok) return jsonResponse({ error: result.error }, 503);
  return jsonResponse(result.data ?? null);
}

export async function handleBrowserPoll(req: Request): Promise<Response> {
  if (!isLoopbackRequest(req)) return loopbackForbidden();
  lastPollAt = Date.now();
  let waitMs = POLL_WAIT_MS;
  if (req.method === "POST") {
    try {
      const raw = (await req.json()) as { wait_ms?: unknown; protocol?: unknown; version?: unknown };
      if (typeof raw?.wait_ms === "number" && raw.wait_ms > 0) {
        waitMs = Math.min(POLL_WAIT_MS, raw.wait_ms);
      }
      recordExtensionHandshake(raw?.protocol, raw?.version);
    } catch {
      // Empty / non-JSON body → defaults, same as a GET poll.
    }
  }
  const cmd = await pollNextCommand(waitMs);
  return jsonResponse({ ok: true, command: cmd ?? null });
}

export async function handleBrowserResult(req: Request): Promise<Response> {
  if (!isLoopbackRequest(req)) return loopbackForbidden();
  const body = await parseJsonBody(req, ResultBodyShape, "invalid result body");
  if (body instanceof Response) return body;
  const result: BrowserResult = body.ok
    ? { cmd_id: body.cmd_id, ok: true, data: body.data ?? null }
    : {
        cmd_id: body.cmd_id,
        ok: false,
        error: body.error ?? "unspecified extension error",
        ...(body.data !== undefined ? { data: body.data } : {}),
      };
  const { matched } = submitResult(result);
  return jsonResponse({ ok: true, matched });
}

export async function handleBrowserProgress(req: Request): Promise<Response> {
  if (!isLoopbackRequest(req)) return loopbackForbidden();
  const body = await parseJsonBody(req, BrowserProgressBodyShape, "invalid progress body");
  if (body instanceof Response) return body;
  markBrowserCommandProgress(body.cmd_id, body.phase);
  return jsonResponse({ ok: true });
}

export async function handleBrowserStatus(req: Request): Promise<Response> {
  if (!isLoopbackRequest(req)) return loopbackForbidden();
  return jsonResponse(getExtensionStatus());
}

// ADR-0082
export async function handleBrowserForeground(req: Request): Promise<Response> {
  if (!isLoopbackRequest(req)) return loopbackForbidden();
  if (req.method === "DELETE") {
    clearForegroundTabPresence();
    return jsonResponse({ ok: true, cleared: true });
  }
  if (!isAmbientContextEnabled()) {
    clearForegroundTabPresence();
    return jsonResponse({ ok: true, accepted: false, reason: "ambient context disabled" });
  }
  const body = await parseJsonBody(req, BrowserForegroundBodyShape, "invalid foreground body");
  if (body instanceof Response) return body;
  const { url, title, host, tab_id, recorded_at } = body;
  let derivedHost = host ?? "";
  if (!derivedHost) {
    try { derivedHost = new URL(url).hostname; } catch { derivedHost = ""; }
  }
  setForegroundTabPresence({
    url,
    title: title ?? "",
    host: derivedHost,
    tab_id: tab_id ?? null,
    recorded_at: recorded_at ?? Date.now(),
  });
  return jsonResponse({ ok: true, accepted: true });
}

export async function handleBrowserTabs(req: Request): Promise<Response> {
  if (!isLoopbackRequest(req)) return loopbackForbidden();
  const url = new URL(req.url);
  const parsed = BrowserTabsQueryShape.safeParse({
    include_unusable: url.searchParams.get("include_unusable") ?? undefined,
    timeout_ms: url.searchParams.get("timeout_ms") ?? undefined,
  });
  if (!parsed.success) return badRequest(parsed.error.issues[0]?.message ?? "invalid tabs query");
  const includeUnusable = parsed.data.include_unusable ?? true;
  return awaitBrowserCommand(
    { type: "tabs", include_unusable: includeUnusable },
    parsed.data.timeout_ms ?? 10_000,
  );
}

export async function handleBrowserActivate(req: Request): Promise<Response> {
  if (!isLoopbackRequest(req)) return loopbackForbidden();
  const body = await parseJsonBody(req, BrowserActivateBodyShape, "invalid activate body");
  if (body instanceof Response) return body;
  return awaitBrowserCommand({ type: "activate_tab", tab_id: body.tab_id }, body.timeout_ms ?? 10_000);
}

export async function handleBrowserHistory(req: Request): Promise<Response> {
  if (!isLoopbackRequest(req)) return loopbackForbidden();
  const url = new URL(req.url);
  const parsed = BrowserHistoryQueryShape.safeParse({ limit: url.searchParams.get("limit") ?? undefined });
  if (!parsed.success) return badRequest(parsed.error.issues[0]?.message ?? "invalid history query");
  return jsonResponse({ commands: listBrowserCommandLogs(parsed.data.limit ?? 50) });
}

export async function handleBrowserRetry(req: Request): Promise<Response> {
  if (!isLoopbackRequest(req)) return loopbackForbidden();
  const body = await parseJsonBody(req, BrowserRetryBodyShape, "invalid retry body");
  if (body instanceof Response) return body;
  const entry = getBrowserCommandLog(body.cmd_id);
  if (!entry) return jsonResponse({ error: "unknown browser command" }, 404);
  if (!entry.retryable || !entry.retry_payload) return jsonResponse({ error: "browser command is not retryable" }, 409);
  return awaitBrowserCommand(entry.retry_payload, body.timeout_ms ?? 30_000);
}
