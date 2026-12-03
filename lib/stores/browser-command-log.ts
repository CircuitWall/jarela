import { getDb } from "@/lib/db";
import type { BrowserCommandPayload } from "@/lib/api/browser-control";
import { parseJsonArrayColumn, queryAll, queryOne, runSql } from "./sql";

export type BrowserCommandStatus = "queued" | "running" | "succeeded" | "failed";

export interface BrowserCommandLogEntry {
  cmd_id: string;
  type: string;
  status: BrowserCommandStatus;
  host: string | null;
  tab_id: number | null;
  summary: string;
  retryable: boolean;
  retry_payload: BrowserCommandPayload | null;
  risk_level: string | null;
  risk_reasons: string[];
  last_phase: string | null;
  last_progress_at: string | null;
  error: string | null;
  created_at: string;
  updated_at: string;
  completed_at: string | null;
}

export interface SanitizedBrowserCommand {
  host: string | null;
  summary: string;
  retryable: boolean;
  retry_payload: BrowserCommandPayload | null;
}

const MAX_ERROR = 1000;
const MAX_SUMMARY = 500;
const now = () => new Date().toISOString();

export function initBrowserCommandLogSchema(): void {
  getDb().exec(`
    CREATE TABLE IF NOT EXISTS browser_command_log (
      cmd_id        TEXT PRIMARY KEY,
      type          TEXT NOT NULL,
      status        TEXT NOT NULL,
      host          TEXT,
      tab_id        INTEGER,
      summary       TEXT NOT NULL,
      retryable     INTEGER NOT NULL DEFAULT 0,
      retry_payload TEXT,
      risk_level    TEXT,
      risk_reasons  TEXT NOT NULL DEFAULT '[]',
      last_phase     TEXT,
      last_progress_at TEXT,
      error         TEXT,
      created_at    TEXT NOT NULL,
      updated_at    TEXT NOT NULL,
      completed_at  TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_browser_command_log_created ON browser_command_log(created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_browser_command_log_status ON browser_command_log(status, created_at DESC);
  `);
  const cols = getDb().prepare("PRAGMA table_info(browser_command_log)").all() as Array<{ name: string }>;
  const names = new Set(cols.map((col) => col.name));
  if (!names.has("last_phase")) getDb().exec("ALTER TABLE browser_command_log ADD COLUMN last_phase TEXT");
  if (!names.has("last_progress_at")) getDb().exec("ALTER TABLE browser_command_log ADD COLUMN last_progress_at TEXT");
}

export function sanitizeBrowserCommandPayload(payload: BrowserCommandPayload): SanitizedBrowserCommand {
  const entry = (summary: string, retryable: boolean, host: string | null = null): SanitizedBrowserCommand => ({
    host, summary, retryable, retry_payload: retryable ? payload : null,
  });
  switch (payload.type) {
    case "navigate": {
      if (!payload.url) return entry(truncate(`Navigate ${payload.to ?? "history"}`), false);
      return entry(truncate(`Navigate to ${summarizeUrl(payload.url)}`), isRetryableUrl(payload.url), hostFromUrl(payload.url));
    }
    case "click":
      return entry(truncate(`Click ${describeLocator(payload)}`), true);
    case "press":
      return entry(truncate(`Press ${payload.key} on ${describeLocator(payload)}`), true);
    case "fill":
      return entry(truncate(`Fill ${describeLocator(payload)}${payload.submit ? " and submit" : ""}`), false);
    case "fill_many":
      return entry(truncate(`Fill ${payload.fields.length} fields${payload.submit_selector || typeof payload.submit_ref === "number" ? " and submit" : ""}`), false);
    case "wait":
      return entry(truncate(`Wait for ${payload.for}${payload.selector ? ` ${payload.selector}` : ""}${payload.text ? ` "${payload.text}"` : ""}`), true);
    case "batch":
      return entry(truncate(`Batch ${payload.steps.length} steps: ${payload.steps.map((step) => step.action).join(" → ")}`), false);
    case "scroll":
      return entry(truncate(payload.selector ? `Scroll ${payload.to} ${payload.selector}` : `Scroll ${payload.to}`), true);
    case "screenshot":
      return entry(truncate(payload.selector ? `Screenshot ${payload.selector}` : "Screenshot viewport"), true);
    case "extract":
      return entry(truncate(payload.selector ? `Extract ${payload.format ?? "text"} from ${payload.selector}` : `Extract ${payload.format ?? "text"} from page`), true);
    case "snapshot":
      return entry("Snapshot page controls", true);
    case "tabs":
      return entry("List browser tabs", true);
    case "activate_tab":
      return entry(`Focus tab ${payload.tab_id}`, true);
  }
}

export function createBrowserCommandLog(cmdId: string, payload: BrowserCommandPayload): void {
  initBrowserCommandLogSchema();
  const sanitized = sanitizeBrowserCommandPayload(payload);
  const risk = classifySanitizedRisk(payload);
  const t = now();
  runSql(
    `INSERT OR REPLACE INTO browser_command_log
    (cmd_id,type,status,host,tab_id,summary,retryable,retry_payload,risk_level,risk_reasons,last_phase,last_progress_at,error,created_at,updated_at,completed_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    cmdId,
    payload.type,
    "queued",
    sanitized.host,
    null,
    sanitized.summary,
    sanitized.retryable ? 1 : 0,
    sanitized.retry_payload ? JSON.stringify(sanitized.retry_payload) : null,
    risk.level,
    JSON.stringify(risk.reasons),
    "queued",
    t,
    null,
    t,
    t,
    null,
  );
}

export function markBrowserCommandRunning(cmdId: string): void {
  initBrowserCommandLogSchema();
  const t = now();
  runSql("UPDATE browser_command_log SET status='running', last_phase=COALESCE(last_phase, 'picked'), last_progress_at=COALESCE(last_progress_at, ?), updated_at=? WHERE cmd_id=?", t, t, cmdId);
}

export function markBrowserCommandProgress(cmdId: string, phase: string): void {
  initBrowserCommandLogSchema();
  const safe = sanitizePhase(phase);
  if (!safe) return;
  const t = now();
  runSql(
    "UPDATE browser_command_log SET status=CASE WHEN status='queued' THEN 'running' ELSE status END, last_phase=?, last_progress_at=?, updated_at=? WHERE cmd_id=?",
    safe, t, t, cmdId,
  );
}

export function completeBrowserCommandLog(cmdId: string, result: { ok: boolean; data?: unknown; error?: string }): void {
  initBrowserCommandLogSchema();
  const t = now();
  const tabId = extractTabId(result.data);
  runSql(
    "UPDATE browser_command_log SET status=?, tab_id=COALESCE(?, tab_id), error=?, updated_at=?, completed_at=? WHERE cmd_id=?",
    result.ok ? "succeeded" : "failed", tabId, result.ok ? null : truncate(result.error ?? "unknown error", MAX_ERROR), t, t, cmdId,
  );
}

export function updateBrowserCommandRisk(cmdId: string, risk: { level?: string; reasons?: string[] } | null): void {
  if (!risk) return;
  initBrowserCommandLogSchema();
  runSql(
    "UPDATE browser_command_log SET risk_level=?, risk_reasons=?, updated_at=? WHERE cmd_id=?",
    risk.level ?? null, JSON.stringify(Array.isArray(risk.reasons) ? risk.reasons : []), now(), cmdId,
  );
}

export function listBrowserCommandLogs(limit = 50): BrowserCommandLogEntry[] {
  initBrowserCommandLogSchema();
  const capped = Math.max(1, Math.min(200, Math.floor(limit)));
  return queryAll<Record<string, unknown>>("SELECT * FROM browser_command_log ORDER BY created_at DESC LIMIT ?", capped)
    .map(rowToEntry);
}

export function getBrowserCommandLog(cmdId: string): BrowserCommandLogEntry | null {
  initBrowserCommandLogSchema();
  const row = queryOne<Record<string, unknown>>("SELECT * FROM browser_command_log WHERE cmd_id=?", cmdId);
  return row ? rowToEntry(row) : null;
}

function rowToEntry(row: Record<string, unknown>): BrowserCommandLogEntry {
  const text = (value: unknown) => typeof value === "string" ? value : null;
  return {
    cmd_id: String(row.cmd_id),
    type: String(row.type),
    status: String(row.status) as BrowserCommandStatus,
    host: text(row.host),
    tab_id: typeof row.tab_id === "number" ? row.tab_id : null,
    summary: String(row.summary ?? ""),
    retryable: Number(row.retryable) === 1,
    retry_payload: parsePayload(row.retry_payload),
    risk_level: text(row.risk_level),
    risk_reasons: parseJsonArrayColumn(row.risk_reasons).filter((v): v is string => typeof v === "string"),
    last_phase: text(row.last_phase),
    last_progress_at: text(row.last_progress_at),
    error: text(row.error),
    created_at: String(row.created_at),
    updated_at: String(row.updated_at),
    completed_at: text(row.completed_at),
  };
}

function parsePayload(raw: unknown): BrowserCommandPayload | null {
  if (typeof raw !== "string" || raw.length === 0) return null;
  try { return JSON.parse(raw) as BrowserCommandPayload; } catch { return null; }
}

function extractTabId(data: unknown): number | null {
  if (!data || typeof data !== "object") return null;
  const raw = (data as Record<string, unknown>).tab_id;
  return typeof raw === "number" && Number.isFinite(raw) ? Math.floor(raw) : null;
}

function classifySanitizedRisk(payload: BrowserCommandPayload): { level: string | null; reasons: string[] } {
  const reasons: string[] = [];
  if (payload.type === "screenshot") reasons.push("captures visible page pixels");
  if (payload.type === "extract" && !payload.selector) reasons.push("reads the whole page");
  if (payload.type === "extract" && payload.format && payload.format !== "text") reasons.push("reads page markup");
  if (payload.type === "fill" && SENSITIVE_FIELD_RE.test(`${payload.selector ?? ""} ${payload.name ?? ""}`)) {
    reasons.push("sensitive field selector");
  }
  if (payload.type === "fill_many") {
    if (payload.fields.length >= 5) reasons.push("batch form fill");
    if (payload.fields.some((field) => SENSITIVE_FIELD_RE.test(`${field.selector ?? ""} ${field.name ?? ""}`))) {
      reasons.push("sensitive field in batch fill");
    }
  }
  if (payload.type === "batch") {
    if (payload.steps.some((step) => step.action === "fill" || step.action === "fill_many")) {
      reasons.push("batch writes form state");
    }
    if (payload.steps.some((step) => step.action === "navigate")) reasons.push("batch navigates");
  }
  return reasons.length > 0 ? { level: "sensitive", reasons: Array.from(new Set(reasons)) } : { level: null, reasons: [] };
}

const SENSITIVE_FIELD_RE = /pass|token|secret|otp|card|cvv|cvc|iban|ssn|personnummer|email|phone|address/i;

/**
 * Human-readable target for the ledger and retry UI. Locators are kept
 * opaque-ish on purpose: the ledger stores the selector or an accessible
 * name, never resolved page content.
 */
function describeLocator(locator: { selector?: string; ref?: number; role?: string; name?: string }): string {
  if (locator.selector) return locator.selector;
  if (locator.role && locator.name) return `${locator.role} "${locator.name}"`;
  if (locator.role) return locator.role;
  if (typeof locator.ref === "number") return `ref ${locator.ref}`;
  return "target";
}

function hostFromUrl(value: string): string | null {
  try { return new URL(value).hostname; } catch { return null; }
}

function summarizeUrl(value: string): string {
  try {
    const url = new URL(value);
    const path = `${url.pathname}${url.search ? "?…" : ""}${url.hash ? "#…" : ""}`;
    return `${url.hostname}${path}`;
  } catch {
    return value;
  }
}

function isRetryableUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return (url.protocol === "http:" || url.protocol === "https:") && !url.search && !url.hash && value.length <= 500;
  } catch {
    return false;
  }
}

function truncate(value: string, max = MAX_SUMMARY): string {
  return value.length > max ? `${value.slice(0, max - 1)}…` : value;
}

function sanitizePhase(phase: string): string | null {
  const safe = String(phase || "").trim().toLowerCase().replace(/[^a-z0-9_-]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 80);
  return safe || null;
}
