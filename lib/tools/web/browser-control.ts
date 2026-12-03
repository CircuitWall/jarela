// ADR-0038

import { tool } from "@langchain/core/tools";
import { z } from "zod";
import { randomUUID } from "node:crypto";
import {
  DEFAULT_COMMAND_TIMEOUT_MS,
  MAX_COMMAND_TIMEOUT_MS,
  enqueueCommand,
  extensionMismatchHint,
  type BrowserCommandPayload,
  type BrowserResult,
} from "@/lib/api/browser-control";
import { writeBinaryFile, writeTextFile } from "@/lib/files";
import { registerLangChainPackage } from "../packages/langchain-package";
import { withStreamDefault } from "../support/tool-metadata";

const Text2k = z.string().min(1).max(2000);
const FillValue = z.string().max(50_000);

const TimeoutMs = z
  .number()
  .int()
  .positive()
  .max(MAX_COMMAND_TIMEOUT_MS)
  .optional()
  .describe(
    `Per-command timeout in milliseconds. Defaults to ${DEFAULT_COMMAND_TIMEOUT_MS}; capped at ${MAX_COMMAND_TIMEOUT_MS}.`,
  );

function run(payload: BrowserCommandPayload, timeout_ms: number | undefined): Promise<BrowserResult> {
  return enqueueCommand(payload, { timeout_ms }).promise;
}

function withMismatchHint(error: string): string {
  const hint = extensionMismatchHint();
  return hint ? `${error} (${hint})` : error;
}

const PERMISSION_DENIED_PATTERNS = [
  /cannot access contents of/i,
  /extension manifest must request permission/i,
  /must request permission to access/i,
  /missing host permission/i,
  /no host permissions? for/i,
];

export function hostPermissionRequired(error: string | undefined): { hostname?: string } | null {
  if (!error) return null;
  if (!PERMISSION_DENIED_PATTERNS.some((re) => re.test(error))) return null;
  const match = error.match(/https?:\/\/([^\s/'"`]+)/i);
  return match ? { hostname: match[1].toLowerCase() } : {};
}

const AWAITING_APPROVAL_PATTERN = /picked it up .*did not return a result/i;
const EXTENSION_ASLEEP_PATTERN = /before the browser extension picked it up|browser extension is not connected/i;

function withAskInstruction(error: string): Record<string, unknown> {
  if (/the Jarela app itself/i.test(error)) {
    return {
      error_code: "app_self_target",
      error: withMismatchHint(error),
      ask_user: true,
      retryable: false,
      next_step:
        "This tab is the app the user is talking to you in, and the extension never lets you drive it. " +
        "Target another tab with browser_tabs, or ask the user how they want to proceed. Do not retry the same call unchanged.",
    };
  }
  if (AWAITING_APPROVAL_PATTERN.test(error)) {
    return {
      error_code: "extension_approval_pending",
      error: withMismatchHint(error),
      ask_user: true,
      retryable: false,
      next_step:
        "Stop and tell the user: a Jarela approval prompt is waiting on the target tab (it appears in the page overlay, " +
        "with Always allow persisting the choice). Do not retry until the user answers; if no prompt is visible, ask them " +
        "to bring that tab to the foreground and retry once.",
    };
  }
  if (EXTENSION_ASLEEP_PATTERN.test(error)) {
    return {
      error_code: "extension_not_responding",
      error: withMismatchHint(error),
      ask_user: true,
      retryable: false,
      next_step:
        "Stop and tell the user the Jarela browser extension is not answering. Ask them to open the browser, click the " +
        "Jarela toolbar icon to wake it, and confirm it is connected; then retry once.",
    };
  }
  const denied = hostPermissionRequired(error);
  if (!denied) return { error: withMismatchHint(error) };
  const host = denied.hostname;
  return {
    error_code: "host_permission_required",
    error: withMismatchHint(error),
    ...(host ? { hostname: host } : {}),
    ask_user: true,
    retryable: false,
    next_step:
      "Stop retrying this call. Ask the user once with " +
      `propose_config_change({ kind: "allow_site", payload: { hostname: "${host ?? "<hostname>"}" }, reason: "..." }) ` +
      "and state that approval lets the agent drive a tab on this host and share its cookies with web_fetch. " +
      "The answer is saved in Settings → Allowed sites (revocable there). Only after the user answers, retry.",
  };
}

function refuse(action: string, error: string): string {
  return JSON.stringify({ action, ok: false, error });
}

function stringifyResult(action: string, result: BrowserResult): string {
  if (!result.ok) return JSON.stringify({ action, ok: false, ...withAskInstruction(result.error) });
  return JSON.stringify({ action, ok: true, data: result.data });
}

const EXTRACT_INLINE_CHAR_LIMIT = 12_000;
const EXTRACT_PREVIEW_CHAR_LIMIT = 2_000;
const DEFAULT_NAVIGATE_TIMEOUT_MS = 90_000;
const DEFAULT_WAIT_TIMEOUT_MS = 15_000;
const DEFAULT_BATCH_BASE_MS = 20_000;
const DEFAULT_BATCH_STEP_MS = 8_000;

type ExtractOutputMode = "auto" | "inline" | "file";

interface BrowserExtractData {
  matched?: boolean;
  format?: string;
  content?: string;
  truncated?: boolean;
  original_length?: number;
  offset?: number;
  next_offset?: number | null;
  [k: string]: unknown;
}

function extensionForExtractFormat(format: string | undefined): "txt" | "html" {
  return format === "html" || format === "outerHTML" ? "html" : "txt";
}

function maybeReduceExtractResult(result: BrowserResult, output: ExtractOutputMode): string {
  if (!result.ok) return stringifyResult("browser_extract", result);
  const data = (result.data ?? {}) as BrowserExtractData;
  const content = typeof data.content === "string" ? data.content : "";
  const shouldWrite = output === "file" || (output === "auto" && (content.length > EXTRACT_INLINE_CHAR_LIMIT || data.truncated === true));
  if (!shouldWrite) return stringifyResult("browser_extract", result);

  const ext = extensionForExtractFormat(data.format);
  const name = `browser-extract-${randomUUID()}.${ext}`;
  const savedTo = writeTextFile(name, content);
  const { content: _content, ...rest } = data;
  void _content;
  const preview = content.slice(0, EXTRACT_PREVIEW_CHAR_LIMIT);
  const ref = {
    name,
    uri: `/api/v1/files/${name}`,
    mimeType: ext === "html" ? "text/html; charset=utf-8" : "text/plain; charset=utf-8",
    size: Buffer.byteLength(content, "utf8"),
    chars: content.length,
  };
  return JSON.stringify({
    action: "browser_extract",
    ok: true,
    data: {
      ...rest,
      result_ref: { ...ref, path: savedTo },
      content_ref: { ...ref, path: savedTo },
      saved_to: savedTo,
      preview,
      preview_chars: preview.length,
    },
    hint:
      data.truncated === true
        ? "The extract was reduced into a local file. Call tool_result_get with result_ref.name to read it, then call browser_extract again with offset=next_offset to continue the page."
        : "The extract was reduced into a local file. Call tool_result_get with result_ref.name to read the full content.",
  });
}

export interface SnapshotInteractive {
  idx: number;
  ref: number;
  role: string;
  name: string;
  selector: string;
  [k: string]: unknown;
}

interface SnapshotData {
  url?: unknown;
  title?: unknown;
  tab_id?: unknown;
  interactive?: unknown;
  tree?: unknown;
  [k: string]: unknown;
}

interface CachedSnapshot {
  at: number;
  tab_id?: number;
  url?: string;
  fingerprint?: string;
  raw?: Record<string, unknown>;
  items: SnapshotInteractive[];
}

const SNAPSHOT_TTL_MS = 5 * 60_000;
const snapshotsByTab = new Map<number, CachedSnapshot>();
let lastSnapshotTabId: number | null = null;
const TAB_INVENTORY_TTL_MS = 5 * 60_000;
let lastTabInventory: { at: number; byRef: Map<number, number>; selfTabIds: Set<number> } | null = null;

function asSnapshot(raw: unknown): CachedSnapshot | null {
  if (!raw || typeof raw !== "object") return null;
  const d = raw as SnapshotData;
  if (!Array.isArray(d.interactive)) return null;
  const items: SnapshotInteractive[] = [];
  for (const item of d.interactive) {
    if (!item || typeof item !== "object") continue;
    const it = item as Record<string, unknown>;
    if (
      typeof it.role !== "string" ||
      typeof it.name !== "string" ||
      typeof it.selector !== "string"
    ) {
      continue;
    }
    if (typeof it.idx !== "number") continue;
    items.push({
      ...(it as unknown as SnapshotInteractive),
      ref: typeof it.ref === "number" ? it.ref : it.idx,
    });
  }
  return {
    at: Date.now(),
    tab_id: typeof d.tab_id === "number" ? d.tab_id : undefined,
    url: typeof d.url === "string" ? d.url : undefined,
    fingerprint: typeof d.fingerprint === "string" ? d.fingerprint : undefined,
    raw: d as Record<string, unknown>,
    items,
  };
}

function rememberSnapshot(snap: CachedSnapshot): void {
  const tabId = snap.tab_id;
  if (typeof tabId !== "number") return;
  snapshotsByTab.set(tabId, snap);
  lastSnapshotTabId = tabId;
}

function getSnapshot(tabId: number | undefined, maxAgeMs = SNAPSHOT_TTL_MS): CachedSnapshot | null {
  if (typeof tabId !== "number") return null;
  const snap = snapshotsByTab.get(tabId);
  if (!snap) return null;
  if (Date.now() - snap.at > maxAgeMs) {
    snapshotsByTab.delete(tabId);
    return null;
  }
  return snap;
}

function cachedSnapshotResult(tabId: number | undefined, maxAgeMs: number | undefined): string | null {
  const snap = getSnapshot(tabId, maxAgeMs ?? SNAPSHOT_TTL_MS);
  if (!snap) return null;
  const raw = snap.raw ?? { url: snap.url, tab_id: snap.tab_id, interactive: snap.items };
  const { interactive: _drop, ...rest } = raw as Record<string, unknown>;
  void _drop;
  return JSON.stringify({
    action: "browser_snapshot",
    ok: true,
    data: {
      ...rest,
      ...(Array.isArray(raw.interactive) ? { interactive: snap.items } : {}),
      cache: {
        hit: true,
        age_ms: Date.now() - snap.at,
        max_age_ms: maxAgeMs ?? SNAPSHOT_TTL_MS,
        fingerprint: snap.fingerprint ?? null,
      },
    },
    hint: "Reused the recent page map. Pass force_refresh=true if the page changed or the cached controls look stale.",
  });
}

export function _resetSnapshotCache(): void {
  snapshotsByTab.clear();
}

export interface LocatorInput {
  selector?: string;
  ref?: number;
  handle?: number;
  role?: string;
  name?: string;
}

export interface TargetLocator {
  selector?: string;
  ref?: number;
  role?: string;
  name?: string;
}

export type LocatorResolution =
  | { ok: true; locator: TargetLocator }
  | { ok: false; error: string };

export function resolveLocator(input: LocatorInput): LocatorResolution {
  const ref = typeof input.ref === "number" ? input.ref : input.handle;
  if (input.selector && (typeof ref === "number" || input.role || input.name)) {
    return { ok: false, error: "provide exactly one of `selector`, `ref`, or `role` + `name`." };
  }
  if (input.selector) return { ok: true, locator: { selector: input.selector } };
  if (typeof ref === "number") return { ok: true, locator: { ref } };
  if (input.role && input.name) return { ok: true, locator: { role: input.role, name: input.name } };
  if (input.role || input.name) {
    return { ok: false, error: "`role` and `name` must be provided together to look up an element by accessible name." };
  }
  return { ok: false, error: "provide one of `selector`, `ref`, or `role` + `name`." };
}

export interface SnapshotItemRef {
  ref: number;
  role: string;
  name: string;
  disabled?: boolean;
}

export interface SnapshotDiff {
  url?: string;
  baseline: "first" | "diff";
  total: number;
  unchanged: number;
  added: SnapshotItemRef[];
  removed: SnapshotItemRef[];
}

function toItemRef(item: SnapshotInteractive): SnapshotItemRef {
  return {
    ref: item.ref,
    role: item.role,
    name: item.name,
    ...(item.disabled === true ? { disabled: true } : {}),
  };
}

export function diffInteractive(prev: CachedSnapshot | null, next: CachedSnapshot): SnapshotDiff {
  if (!prev || prev.url !== next.url) {
    return {
      url: next.url,
      baseline: "first",
      total: next.items.length,
      unchanged: 0,
      added: next.items.slice(0, 40).map(toItemRef),
      removed: [],
    };
  }
  const key = (i: SnapshotInteractive) => `${i.role}|${i.name}|${i.selector}`;
  const prevKeys = new Set(prev.items.map(key));
  const nextKeys = new Set(next.items.map(key));
  const added = next.items.filter((i) => !prevKeys.has(key(i)));
  const removed = prev.items.filter((i) => !nextKeys.has(key(i)));
  return {
    url: next.url,
    baseline: "diff",
    total: next.items.length,
    unchanged: next.items.length - added.length,
    added: added.slice(0, 25).map(toItemRef),
    removed: removed.slice(0, 15).map(toItemRef),
  };
}

function formatActionResult(action: string, result: BrowserResult): string {
  if (!result.ok) {
    return JSON.stringify({
      action,
      ok: false,
      ...withAskInstruction(result.error),
      ...(result.data !== undefined ? { data: result.data } : {}),
    });
  }
  const data = (result.data ?? {}) as Record<string, unknown>;
  const snap = asSnapshot(data.snapshot);
  if (!snap) return JSON.stringify({ action, ok: true, data });
  const prev = getSnapshot(snap.tab_id);
  rememberSnapshot(snap);
  const diff = diffInteractive(prev, snap);
  const { snapshot: _drop, ...rest } = data;
  void _drop;
  const rawSnap = data.snapshot as Record<string, unknown> | undefined;
  const page: Record<string, unknown> = {
    url: snap.url,
    total_interactive: snap.items.length,
  };
  if (rawSnap && typeof rawSnap.title === "string") page.title = rawSnap.title;
  if (rawSnap && typeof rawSnap.text === "string") page.text = clipText(rawSnap.text, 1_500);
  return JSON.stringify({
    action,
    ok: true,
    data: rest,
    page,
    diff,
    hint:
      "`diff.added` / `diff.removed` list the elements that changed after this action. Refer to them by `ref` on the next browser_click / browser_fill — no need to call browser_snapshot first.",
  });
}

function clipText(value: string, max: number): string {
  return value.length > max ? `${value.slice(0, max - 1)}…` : value;
}

export function formatTree(tree: unknown, limit = 200): string | null {
  if (!Array.isArray(tree) || tree.length === 0) return null;
  const lines: string[] = [];
  for (const node of tree.slice(0, limit)) {
    if (!node || typeof node !== "object") continue;
    const n = node as Record<string, unknown>;
    if (typeof n.role !== "string") continue;
    const depth = typeof n.depth === "number" ? Math.max(0, Math.min(n.depth, 20)) : 0;
    const label = typeof n.name === "string" ? n.name : "";
    const ref = typeof n.ref === "number" ? ` [ref ${n.ref}]` : "";
    lines.push(`${"  ".repeat(depth)}${n.role}${label ? ` "${label}"` : ""}${ref}`);
  }
  return lines.length > 0 ? lines.join("\n") : null;
}

function browserTool<S extends z.ZodObject<z.ZodRawShape>>(
  name: string,
  description: string,
  schema: S,
  func: (input: z.infer<S>) => Promise<string>,
) {
  return withStreamDefault(tool(func, { name, description, schema }), true);
}

export const browserNavigateTool = browserTool(
  "browser_navigate",
  "Drive the user's browser: open `url`, or move through history with `to: \"back\" | \"forward\" | \"reload\"`. The Jarela browser extension must be installed and connected. " +
    "Returns once the page reports loaded (or `wait_for_selector` resolves) and reports a tab crash or discard instead of timing out. The response includes a `diff` of the interactive controls on the new page — use the numeric `ref` from those entries on the next `browser_click`/`browser_fill` instead of calling `browser_snapshot` first. " +
    "Only http and https URLs are accepted. " +
    "Uses a 90s default timeout so approval prompts and slow navigations have enough room; pass `timeout_ms` only when you intentionally want a different budget. " +
    "Use this only when the user has explicitly asked you to drive their browser — opening arbitrary URLs surprises users.",
  z.object({
    url: z.string().url().optional().describe("Absolute http(s) URL to navigate the active tab to."),
    to: z.enum(["back", "forward", "reload"]).optional()
      .describe("History move instead of a URL. Use `reload` after the page changed server-side."),
    wait_for_selector: Text2k.optional()
      .describe("CSS selector to wait for before returning. Useful when the target page is JS-rendered."),
    timeout_ms: TimeoutMs,
  }),
  async ({ url, to, wait_for_selector, timeout_ms }) => {
    if (!url && !to) return refuse("browser_navigate", "provide either `url` or `to` (back/forward/reload).");
    if (url && to) return refuse("browser_navigate", "provide either `url` or `to`, not both.");
    const result = await run(
      { type: "navigate", ...(url ? { url } : {}), ...(to ? { to } : {}), wait_for_selector, auto_snapshot: true },
      timeout_ms ?? DEFAULT_NAVIGATE_TIMEOUT_MS,
    );
    return formatActionResult("browser_navigate", result);
  },
);

const LocatorFields = {
  selector: Text2k.optional().describe("CSS selector. Use this only when you already hold an exact selector; prefer `ref`."),
  ref: z.number().int().min(0).optional()
    .describe("Durable handle from browser_snapshot or a previous action `diff`. Resolved in the page, so it survives re-renders."),
  role: z.string().min(1).max(60).optional().describe("ARIA-like role (`button`, `link`, `textbox`, ...). Pair with `name`."),
  name: z.string().min(1).max(200).optional()
    .describe("Accessible name (case-insensitive; exact match preferred, otherwise substring). Pair with `role`."),
};

export const browserClickTool = browserTool(
  "browser_click",
  "Click an element in the active tab. Identify the target with EXACTLY ONE of: `ref` (from the most recent snapshot or action diff), `role` + `name` (accessible-name lookup), or `selector` (CSS, last resort). " +
    "Resolution happens against the live DOM and a stale or ambiguous target is retried once after refreshing the page map, so you do not need a `browser_snapshot` call between steps. " +
    "The response includes a fresh diff so you can chain the next action directly.",
  z.object({ ...LocatorFields, timeout_ms: TimeoutMs }),
  async ({ selector, ref, role, name, timeout_ms }) => {
    const loc = resolveLocator({ selector, ref, role, name });
    if (!loc.ok) return refuse("browser_click", loc.error);
    return formatActionResult("browser_click", await run({ type: "click", ...loc.locator, auto_snapshot: true }, timeout_ms));
  },
);

export const browserPressTool = browserTool(
  "browser_press",
  "Press a key or chord in the active tab: `key: \"Escape\"`, `\"Enter\"`, `\"Tab\"`, `\"ArrowDown\"`, or a chord such as `\"Control+a\"`. " +
    "Without a locator the key goes to the focused element, which is how you dismiss a modal or a menu. With a locator the element is focused first. " +
    "Use this instead of clicking when a control only reacts to the keyboard.",
  z.object({
    ...LocatorFields,
    key: z.string().min(1).max(80).describe("Key, chord (`Control+a`), or named key such as `Enter` / `Escape` / `Tab`."),
    timeout_ms: TimeoutMs,
  }),
  async ({ selector, ref, role, name, key, timeout_ms }) => {
    const hasLocator = Boolean(selector) || typeof ref === "number" || Boolean(role) || Boolean(name);
    const loc = hasLocator
      ? resolveLocator({ selector, ref, role, name })
      : { ok: true as const, locator: {} };
    if (!loc.ok) return refuse("browser_press", loc.error);
    return formatActionResult("browser_press", await run({ type: "press", ...loc.locator, key, auto_snapshot: true }, timeout_ms));
  },
);

export const browserFillTool = browserTool(
  "browser_fill",
  "Type `value` into the input/textarea/contenteditable (or choose an option in a `<select>`) in the active tab. Identify the target with EXACTLY ONE of: `ref`, `role` + `name`, or `selector`. " +
    "For a select, pass the option's value or its visible text. " +
    "When `submit` is true the enclosing form is submitted after typing. The response includes a fresh diff so you can chain the next action without a separate snapshot call.",
  z.object({
    ...LocatorFields,
    value: FillValue.describe("Text to type into the field. Replaces the existing value."),
    submit: z.boolean().optional().describe("Submit the enclosing form (or press Enter) after typing."),
    timeout_ms: TimeoutMs,
  }),
  async ({ selector, ref, role, name, value, submit, timeout_ms }) => {
    const loc = resolveLocator({ selector, ref, role, name });
    if (!loc.ok) return refuse("browser_fill", loc.error);
    return formatActionResult("browser_fill", await run({ type: "fill", ...loc.locator, value, submit, auto_snapshot: true }, timeout_ms));
  },
);

const LocatorField = z.object({
  ...LocatorFields,
  value: FillValue.describe("Text to type into the field. Replaces the existing value."),
});

export const browserFillManyTool = browserTool(
  "browser_fill_many",
  "Fill multiple fields in the active tab in one browser round-trip. Prefer this over repeated `browser_fill` calls for forms. " +
    "Each field uses EXACTLY ONE locator: `ref`, `role` + `name`, or `selector`. " +
    "Raw values are sent only to the local browser extension and are not included in command history. Use `submit_ref` (preferred) or `submit_selector` to submit after all fields are filled.",
  z.object({
    fields: z.array(LocatorField).min(1).max(25).describe("Fields to fill, in page order."),
    submit_ref: z.number().int().min(0).optional().describe("Ref of the submit control to click after filling."),
    submit_selector: Text2k.optional().describe("CSS selector for the submit button to click after all fields are filled."),
    timeout_ms: TimeoutMs,
  }),
  async ({ fields, submit_selector, submit_ref, timeout_ms }) => {
    const resolved = [];
    for (const [idx, field] of fields.entries()) {
      const loc = resolveLocator(field);
      if (!loc.ok) return refuse("browser_fill_many", `field ${idx}: ${loc.error}`);
      resolved.push({ ...loc.locator, value: field.value });
    }
    const result = await run(
      { type: "fill_many", fields: resolved, submit_selector, submit_ref, auto_snapshot: true },
      timeout_ms,
    );
    return formatActionResult("browser_fill_many", result);
  },
);

export const browserScrollTool = browserTool(
  "browser_scroll",
  "Scroll the active tab. `to: top|bottom` scrolls the viewport. With `to: into-view` plus a locator (`ref`, `role` + `name`, or `selector`) scrolls that element into view.",
  z.object({
    ...LocatorFields,
    to: z.enum(["top", "bottom", "into-view"]).describe("Scroll target."),
    timeout_ms: TimeoutMs,
  }),
  async ({ selector, ref, role, name, to, timeout_ms }) => {
    if (to !== "into-view") {
      return stringifyResult("browser_scroll", await run({ type: "scroll", to }, timeout_ms));
    }
    const loc = resolveLocator({ selector, ref, role, name });
    if (!loc.ok) return refuse("browser_scroll", loc.error);
    return stringifyResult("browser_scroll", await run({ type: "scroll", ...loc.locator, to }, timeout_ms));
  },
);

export const browserWaitTool = browserTool(
  "browser_wait",
  "Wait for a page condition before the next step: `for: \"selector\"` (element appears), `\"text\"` (visible text appears), `\"url\"` (location matches), `\"idle\"` (DOM quiet and document complete), `\"time\"` (fixed pause). " +
    "Use this instead of re-snapshotting in a loop when an action starts a request or a render. `idle` is a DOM-quiet check, not a network-inspector claim.",
  z.object({
    for: z.enum(["selector", "text", "url", "idle", "time"]).describe("Condition to wait for."),
    selector: Text2k.optional().describe("Required when `for` is `selector`."),
    text: Text2k.optional().describe("Required when `for` is `text`. Case-insensitive substring."),
    url: Text2k.optional().describe("Required when `for` is `url`. Case-insensitive substring of location.href."),
    quiet_ms: z.number().int().positive().max(10_000).optional().describe("Quiet window for `for: idle`. Defaults to 500ms."),
    timeout_ms: TimeoutMs,
  }),
  async ({ for: waitFor, selector, text, url, quiet_ms, timeout_ms }) => {
    const result = await run(
      { type: "wait", for: waitFor, selector, text, url, quiet_ms, timeout_ms },
      timeout_ms ?? DEFAULT_WAIT_TIMEOUT_MS + 5_000,
    );
    return stringifyResult("browser_wait", result);
  },
);

const BatchExpectField = z.object({
  selector: Text2k.optional(),
  text: Text2k.optional(),
  url: Text2k.optional(),
  idle: z.boolean().optional(),
  timeout_ms: z.number().int().positive().max(MAX_COMMAND_TIMEOUT_MS).optional(),
});

const BatchStepField = z.object({
  action: z.enum(["navigate", "click", "fill", "fill_many", "scroll", "press", "wait"]),
  ...LocatorFields,
  url: z.string().url().optional(),
  to: z.enum(["back", "forward", "reload", "top", "bottom", "into-view"]).optional(),
  value: FillValue.optional(),
  submit: z.boolean().optional(),
  fields: z.array(LocatorField).min(1).max(25).optional(),
  submit_selector: Text2k.optional(),
  key: z.string().min(1).max(80).optional(),
  for: z.enum(["selector", "text", "url", "idle", "time"]).optional(),
  text: Text2k.optional(),
  timeout_ms: z.number().int().positive().max(MAX_COMMAND_TIMEOUT_MS).optional(),
  expect: BatchExpectField.optional(),
});

export const browserBatchTool = browserTool(
  "browser_batch",
  "Run an ordered list of browser steps in ONE extension round trip. This is the default for any multi-step flow: click → type → press Enter → expect results, or fill several fields and submit. " +
    "Each step is `{ action, ...step fields, expect? }`. Steps run in order and stop at the first failure or unmet expectation; later steps are reported as not executed, so nothing runs against a page that has already diverged. " +
    "Put an `expect` on the step whose effect you care about (`selector`, `text`, `url`, or `idle`) instead of adding a `wait` step. " +
    "The response lists per-step status plus one diff of the page afterwards. Do not wrap a single action in a batch; call that tool directly. " +
    "A step that needs the user's approval stops the batch and surfaces the prompt.",
  z.object({
    steps: z.array(BatchStepField).min(1).max(20).describe("Ordered steps. Each is one action, optionally followed by its expectation."),
    timeout_ms: TimeoutMs,
  }),
  async ({ steps, timeout_ms }) => {
    const budget = timeout_ms ?? Math.min(MAX_COMMAND_TIMEOUT_MS, DEFAULT_BATCH_BASE_MS + steps.length * DEFAULT_BATCH_STEP_MS);
    return formatActionResult("browser_batch", await run({ type: "batch", steps, auto_snapshot: true }, budget));
  },
);

interface ScreenshotData {
  base64?: string;
  media_type?: string;
}

export const browserScreenshotTool = browserTool(
  "browser_screenshot",
  "Take a screenshot of the active tab and store it as a local file. Returns a `/api/v1/files/<name>` URL and a ready-to-use `markdown` snippet. " +
    "Without a locator the visible viewport is captured; with `ref` or `selector` only that element is cropped. A pinned or background target is briefly activated for the capture and the user's tab is restored afterwards. " +
    "Screenshots are a visual fallback — use `browser_snapshot` for reading structure and text. `full_page` cannot be honoured from a viewport capture and says so.",
  z.object({
    ...LocatorFields,
    format: z.enum(["png", "jpeg"]).optional().describe("Image format. Defaults to png."),
    full_page: z.boolean().optional().describe("Request the whole scrollable page. Reported back as unavailable when it cannot be honoured."),
    timeout_ms: TimeoutMs,
  }),
  async ({ selector, ref, format, full_page, timeout_ms }) => {
    const hasLocator = Boolean(selector) || typeof ref === "number";
    const loc = hasLocator ? resolveLocator({ selector, ref }) : { ok: true as const, locator: {} };
    if (!loc.ok) return refuse("browser_screenshot", loc.error);
    const result = await run(
      { type: "screenshot", ...loc.locator, format: format ?? "png", full_page },
      timeout_ms,
    );
    if (!result.ok) return stringifyResult("browser_screenshot", result);
    const sd = (result.data ?? {}) as ScreenshotData & { activated_for_capture?: boolean };
    if (!sd.base64) return refuse("browser_screenshot", "extension returned no image data");
    const mime = sd.media_type ?? (format === "jpeg" ? "image/jpeg" : "image/png");
    const ext = mime === "image/jpeg" ? "jpg" : "png";
    const name = `browser-${randomUUID()}.${ext}`;
    const data = Buffer.from(sd.base64, "base64");
    const savedTo = writeBinaryFile(name, data);
    const url = `/api/v1/files/${name}`;
    return JSON.stringify({
      action: "browser_screenshot",
      ok: true,
      data: {
        url,
        path: savedTo,
        markdown: `![browser screenshot](${url})`,
        media_type: mime,
        bytes: data.length,
        ...(sd.activated_for_capture ? { activated_for_capture: true } : {}),
      },
      hint: "Embed the screenshot in your reply by writing the `markdown` field verbatim.",
    });
  },
);

export const browserExtractTool = browserTool(
  "browser_extract",
  "Read text or HTML from the active tab. Without `selector` returns the whole body; with one returns the matching element. " +
    "`format: text` strips markup (default), `html` returns innerHTML, `outerHTML` includes the element tag itself. " +
    "For large pages, read in chunks: if `truncated` is true, call again with `offset` set to `next_offset` until it returns null.",
  z.object({
    selector: Text2k.optional().describe("CSS selector to scope the extraction to. Omit to extract the whole page body."),
    format: z.enum(["text", "html", "outerHTML"]).optional().describe("Output format. Defaults to `text`."),
    max_chars: z.number().int().positive().max(200_000).optional()
      .describe("Cap the returned content at this many characters. Default is unbounded up to the extension's own page-size limit."),
    offset: z.number().int().min(0).optional()
      .describe("Start reading at this character offset. Use `next_offset` from a truncated prior result to continue a large page."),
    output: z.enum(["auto", "inline", "file"]).optional()
      .describe("How to return extracted content. `auto` writes large/truncated content to a local file with preview metadata; `inline` returns content directly; `file` always writes a local file."),
    timeout_ms: TimeoutMs,
  }),
  async ({ selector, format, max_chars, offset, output, timeout_ms }) => {
    const result = await run(
      { type: "extract", selector, format: format ?? "text", max_chars, offset },
      timeout_ms,
    );
    return maybeReduceExtractResult(result, output ?? "auto");
  },
);

export const browserSnapshotTool = browserTool(
  "browser_snapshot",
  "Return the page as an indented accessibility tree — role, accessible name, and a durable `ref` for every control — plus a text excerpt. This is the primary read: it is enough to decide the next action in one call. " +
    "`filter: \"interactive\"` (default) lists only controls; `\"text\"` adds text-bearing nodes; `\"all\"` also includes containers. `depth` caps nesting, `ref` scopes the read to one subtree. " +
    "Repeated calls reuse a recent page map per tab; pass `force_refresh: true` after switching tabs, or when the cached tree looks stale. " +
    "You usually do NOT need this after an action: navigate/click/fill already return a diff with refs.",
  z.object({
    filter: z.enum(["interactive", "text", "all"]).optional().describe("What to include. Defaults to interactive."),
    depth: z.number().int().positive().max(40).optional().describe("Maximum nesting depth. Defaults to 15."),
    ref: z.number().int().min(0).optional().describe("Scope the read to this element's subtree."),
    max_items: z.number().int().positive().max(300).optional()
      .describe("Cap the number of interactive elements returned. Defaults to 80."),
    include_inventory: z.boolean().optional()
      .describe("Also return the flat inventory (selectors, hrefs, select options). Off by default to keep the payload small."),
    include_hidden: z.boolean().optional().describe("Include elements hidden by CSS / aria-hidden. Defaults to false."),
    force_refresh: z.boolean().optional().describe("Ignore the per-tab snapshot cache and rediscover the page."),
    max_age_ms: z.number().int().positive().max(SNAPSHOT_TTL_MS).optional()
      .describe("Maximum age of a reusable cached snapshot. Defaults to 5 minutes."),
    timeout_ms: TimeoutMs,
  }),
  async ({ filter, depth, ref, max_items, include_inventory, include_hidden, force_refresh, max_age_ms, timeout_ms }) => {
    const effectiveFilter = filter ?? "interactive";
    const cacheable =
      !force_refresh &&
      !include_hidden &&
      !max_items &&
      typeof ref !== "number" &&
      !depth &&
      !include_inventory &&
      effectiveFilter === "interactive";
    if (cacheable) {
      const cached = cachedSnapshotResult(lastSnapshotTabId ?? undefined, max_age_ms);
      if (cached) return cached;
    }
    const result = await run(
      { type: "snapshot", max_items, include_hidden, filter: effectiveFilter, depth, ref },
      timeout_ms,
    );
    if (!result.ok) return stringifyResult("browser_snapshot", result);
    const data = (result.data ?? {}) as Record<string, unknown>;
    const snap = asSnapshot(data);
    if (snap) rememberSnapshot(snap);
    const { interactive: _interactive, tree: rawTree, text, headings, landmarks, ...rest } = data;
    void _interactive;
    void headings;
    void landmarks;
    const tree = formatTree(rawTree);
    const textValue = typeof text === "string" ? clipText(text, 12_000) : null;
    const hasStructure = tree !== null || typeof rest.url === "string";
    if (!hasStructure && !textValue) {
      return JSON.stringify({
        action: "browser_snapshot",
        ok: false,
        error:
          withMismatchHint(
            "the extension returned no page structure or text for this tab. " +
            "Reload the extension (chrome://extensions → reload) so its service worker runs current code, then retry.",
          ),
        data: rest,
      });
    }
    return JSON.stringify({
      action: "browser_snapshot",
      ok: true,
      data: {
        ...rest,
        tree,
        text: textValue,
        ...(include_inventory && Array.isArray(_interactive) ? { interactive: _interactive } : {}),
        cache: { hit: false, tab_id: snap?.tab_id ?? null },
      },
      hint:
        tree !== null
          ? "`tree` is the page structure; act with `ref` from the bracketed handles. Pass `include_inventory: true` only when you need selectors or link targets."
          : "The page exposed no actionable structure. Try filter: \"text\" to read it, or browser_extract for raw text.",
    });
  },
);

export const browserTabsTool = browserTool(
  "browser_tabs",
  "List browser tabs known to the Jarela extension: a small `tab_ref`, tab id, window id, active/focused/pinned/foreground markers, title, URL/host when permissions allow, and whether the tab can be scripted. " +
    "The Jarela app's own tab is marked `self: true` and `usable: false`; it is never a valid target. " +
    "Use `tab_ref` with `browser_activate_tab`. The inventory is a snapshot in time: re-run this if a target tab was opened or closed since. " +
    "Tabs whose title and URL were withheld need host access granted in the extension options.",
  z.object({
    include_unusable: z.boolean().optional().describe("Include chrome://, extension, blank, or metadata-unavailable tabs. Defaults to true."),
    timeout_ms: TimeoutMs,
  }),
  async ({ include_unusable, timeout_ms }) => {
    const result = await run({ type: "tabs", include_unusable: include_unusable ?? true }, timeout_ms);
    if (!result.ok) return stringifyResult("browser_tabs", result);
    const data = (result.data ?? {}) as { tabs?: unknown; [k: string]: unknown };
    const tabs = Array.isArray(data.tabs) ? (data.tabs as Array<Record<string, unknown>>) : [];
    const byRef = new Map<number, number>();
    const selfTabIds = new Set<number>();
    const annotated = tabs.map((tab, index) => {
      const ref = index + 1;
      if (typeof tab.tab_id === "number") {
        byRef.set(ref, tab.tab_id);
        if (tab.self === true) selfTabIds.add(tab.tab_id);
      }
      return { tab_ref: ref, ...tab } as Record<string, unknown>;
    });
    lastTabInventory = { at: Date.now(), byRef, selfTabIds };
    const unidentified = annotated.filter((tab) => tab.usable === false && !tab.url).length;
    const selfTabs = annotated.filter((tab) => tab.self === true).length;
    return JSON.stringify({
      action: "browser_tabs",
      ok: true,
      data: {
        ...data,
        tabs: annotated,
        ...(unidentified > 0
          ? {
              metadata_hint:
                `${unidentified} tab(s) could not be identified because Chrome withheld their title and URL. ` +
                "Grant host access for those sites in the Jarela extension options to see and target them.",
            }
          : {}),
        ...(selfTabs > 0
          ? {
              self_hint:
                `${selfTabs} tab(s) are marked self: true — the Jarela app itself. ` +
                "They are listed for context but cannot be targeted by any browser tool.",
            }
          : {}),
      },
      hint: "Address a tab with `tab_ref` (small and stable for this inventory) rather than `tab_id`. Tabs marked `self` are the Jarela app and are not operable.",
    });
  },
);

export const browserActivateTabTool = browserTool(
  "browser_activate_tab",
  "Focus a browser tab. Pass `tab_ref` from the most recent `browser_tabs` (preferred) or a literal `tab_id`. " +
    "This activates the tab and asks Chromium to focus its window. " +
    "Use only when the user asked you to control browser focus or a workflow clearly needs a different open tab. This does not change the pinned target unless the user pins that tab separately.",
  z.object({
    tab_ref: z.number().int().positive().optional().describe("`tab_ref` from the most recent browser_tabs result."),
    tab_id: z.number().int().positive().optional().describe("Literal Chrome tab id, when you already have one."),
    timeout_ms: TimeoutMs,
  }),
  async ({ tab_ref, tab_id, timeout_ms }) => {
    let resolved = tab_id;
    if (typeof resolved !== "number") {
      const inventory = lastTabInventory;
      if (!inventory || Date.now() - inventory.at > TAB_INVENTORY_TTL_MS) {
        return refuse("browser_activate_tab", "tab_ref needs a recent tab inventory — call browser_tabs first.");
      }
      const mapped = inventory.byRef.get(tab_ref as number);
      if (typeof mapped !== "number") {
        return refuse(
          "browser_activate_tab",
          `tab_ref ${tab_ref} is not in the last tab inventory (${inventory.byRef.size} tabs). Re-run browser_tabs.`,
        );
      }
      resolved = mapped;
    }
    const inventory = lastTabInventory;
    if (
      inventory &&
      Date.now() - inventory.at <= TAB_INVENTORY_TTL_MS &&
      typeof resolved === "number" &&
      inventory.selfTabIds.has(resolved)
    ) {
      return JSON.stringify({
        action: "browser_activate_tab",
        ok: false,
        ...withAskInstruction("this tab is the Jarela app itself — it is not a browser-control target"),
      });
    }
    return stringifyResult("browser_activate_tab", await run({ type: "activate_tab", tab_id: resolved }, timeout_ms));
  },
);

registerLangChainPackage({
  category: "Web",
  tools: {
    read: [browserScreenshotTool, browserExtractTool, browserSnapshotTool, browserWaitTool, browserTabsTool],
    write: [browserNavigateTool, browserClickTool, browserPressTool, browserFillTool, browserFillManyTool, browserScrollTool, browserBatchTool, browserActivateTabTool],
  },
});