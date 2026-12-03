import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { errorMessage } from "@/lib/utils/error";
import { createBackgroundResult, getBackgroundResult, listBackgroundResults, backgroundResultExists, BACKGROUND_RESULT_MAX_BYTES } from "@/lib/stores/background-results";
import { finishBackgroundOperation, withSystemSignalTransaction, type SignalPayload } from "@/lib/stores/system-signals";
import { beginThreadOperation } from "@/lib/lifecycle/system-signals";
import { getOrCreateGlobal } from "@/lib/utils/global-state";
import { getConfig } from "@/lib/env/config";
import { utf8ByteWindow } from "@/lib/utils/text";

export type AsyncStatus = "pending" | "done" | "error";

export interface AsyncResultRecord {
  key: string;
  tool: string;
  status: AsyncStatus;
  started_at: number;
  finished_at: number | null;
  result: string | null;
  error: string | null;
  progress_bytes: number;
  progress: string;
  last_output_at: number | null;
  exit_code: number | null;
  log_path: string | null;
  owner_thread_id?: string;
}

export const PROGRESS_WINDOW_BYTES = 64 * 1024;

export const PROGRESS_LOG_MAX_BYTES = 8 * 1024 * 1024;

export const PROGRESS_LOG_RETENTION_MS = 24 * 60 * 60 * 1000;

export const DEFAULT_TTL_MS = 10 * 60 * 1000;

export const MAX_ENTRIES = 256;

const SWEEP_INTERVAL_MS = 60 * 1000;

interface PendingSettlement {
  status: "done" | "error";
  result: string | null;
  error: string | null;
  kind: "background_tool.completed" | "background_tool.failed" | "background_tool.timed_out";
  attempts: number;
  availableAt: number;
}
const state = getOrCreateGlobal("__jarela_async_result_state", () => ({
  records: new Map<string, AsyncResultRecord>(),
  pendingSettlements: new Map<string, PendingSettlement>(),
  logs: new Map<string, fs.WriteStream>(),
  sweeper: null as ReturnType<typeof setInterval> | null,
}));
const STORE = state.records;
const pendingSettlements = state.pendingSettlements;
const LOGS = state.logs;

function ensureSweeper(): void {
  if (state.sweeper) return;
  state.sweeper = setInterval(() => {
    retryAsyncResultSettlements();
    sweepExpired(DEFAULT_TTL_MS);
  }, SWEEP_INTERVAL_MS);
  (state.sweeper as unknown as { unref?: () => void }).unref?.();
}

export function stopAsyncResults(): void {
  if (state.sweeper) {
    clearInterval(state.sweeper);
    state.sweeper = null;
  }
}

export function startAsyncCall(tool: string): string {
  ensureSweeper();
  enforceCap();
  const key = `async_${crypto.randomBytes(8).toString("hex")}`;
  STORE.set(key, {
    key,
    tool,
    status: "pending",
    started_at: Date.now(),
    finished_at: null,
    result: null,
    error: null,
    ...NO_PROGRESS,
    exit_code: null,
  });
  return key;
}

const NO_PROGRESS = { progress_bytes: 0, progress: "", last_output_at: null, log_path: null } as const;

function dropOrphan(key: string): void {
  STORE.delete(key);
  pendingSettlements.delete(key);
  closeProgressLog(key);
}

function trimToBytes(text: string, maxBytes: number): string {
  if (Buffer.byteLength(text, "utf8") <= maxBytes) return text;
  let low = 0;
  let high = text.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (Buffer.byteLength(text.slice(-mid), "utf8") <= maxBytes) low = mid;
    else high = mid - 1;
  }
  return text.slice(-low);
}

function pruneProgressLogs(dir: string): void {
  const now = Date.now();
  let entries: fs.Dirent[];
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith(".log")) continue;
    const full = path.join(dir, entry.name);
    try {
      if (now - fs.statSync(full).mtimeMs > PROGRESS_LOG_RETENTION_MS) fs.unlinkSync(full);
    } catch {
      // A log being written right now, or already removed — either way the
      // next sweep looks again.
    }
  }
}

function openProgressLog(record: AsyncResultRecord): fs.WriteStream | null {
  const existing = LOGS.get(record.key);
  if (existing) return existing;
  if (!record.log_path) {
    try {
      const dir = path.join(getConfig().dataDir, "background-tasks");
      fs.mkdirSync(dir, { recursive: true });
      pruneProgressLogs(dir);
      record.log_path = path.join(dir, `${record.key}.log`);
    } catch {
      return null;
    }
  }
  try {
    const stream = fs.createWriteStream(record.log_path, { flags: "a" });
    stream.on("error", () => {
      LOGS.delete(record.key);
      record.log_path = null;
    });
    LOGS.set(record.key, stream);
    return stream;
  } catch {
    record.log_path = null;
    return null;
  }
}

function closeProgressLog(key: string, removeFile = false): void {
  const stream = LOGS.get(key);
  if (!stream) return;
  LOGS.delete(key);
  const path = (stream as unknown as { path?: string }).path;
  try {
    stream.end(() => {
      if (!removeFile || !path) return;
      try { fs.unlinkSync(path); } catch { /* already gone */ }
    });
  } catch { /* best effort */ }
}

export function appendAsyncProgress(key: string, text: string): void {
  if (!text) return;
  const record = STORE.get(key);
  if (!record || record.status !== "pending") return;
  record.progress_bytes += Buffer.byteLength(text, "utf8");
  record.progress = trimToBytes(`${record.progress}${text}`, PROGRESS_WINDOW_BYTES);
  record.last_output_at = Date.now();

  let stream: fs.WriteStream | null = LOGS.get(key) ?? null;
  if (!stream) stream = openProgressLog(record);
  if (!stream) return;
  if (stream.bytesWritten >= PROGRESS_LOG_MAX_BYTES) {
    try { stream.write("\n[output log truncated]\n"); } catch { /* best effort */ }
    closeProgressLog(key);
    record.log_path = null;
    return;
  }
  try { stream.write(text); } catch { /* best effort */ }
}

export interface AsyncProgressPage {
  text: string;
  offset: number;
  next_offset: number;
  total_bytes: number;
  dropped_bytes: number;
  eof: boolean;
}

export function readAsyncProgress(
  key: string,
  offset = 0,
  limit = 8 * 1024,
  threadId?: string,
): AsyncProgressPage | null {
  const record = getAsyncResult(key, threadId);
  if (!record) return null;
  const bytes = Buffer.from(record.progress, "utf8");
  const windowStart = record.progress_bytes - bytes.length;
  const requested = Number.isFinite(offset) ? Math.max(0, Math.floor(offset)) : 0;
  const start = Math.max(requested, windowStart);
  const page = utf8ByteWindow(bytes, start - windowStart, Math.max(1, Math.floor(limit)));
  const nextOffset = windowStart + page.end;
  return {
    text: bytes.subarray(page.start, page.end).toString("utf8"),
    offset: windowStart + page.start,
    next_offset: nextOffset,
    total_bytes: record.progress_bytes,
    dropped_bytes: start - requested,
    eof: nextOffset >= record.progress_bytes,
  };
}

function exitCodeOf(result: string | null): number | null {
  if (!result) return null;
  try {
    const parsed = JSON.parse(result) as { exit_code?: unknown };
    return typeof parsed.exit_code === "number" ? parsed.exit_code : null;
  } catch {
    return null;
  }
}
export function startOwnedAsyncCall(tool: string, threadId: unknown, signalContinuation = false, extraPayload: SignalPayload = {}): { key: string; owned: boolean } {
  const key = startAsyncCall(tool);
  if (typeof threadId !== "string") return { key, owned: false };
  let owned = false;
  try {
    withSystemSignalTransaction(() => {
      const operationId = beginThreadOperation(threadId, "background_tool", key, { ...extraPayload, tool, wake_eligible: !signalContinuation });
      if (operationId) {
        attachAsyncResultOwner(key, threadId);
        owned = true;
      }
    });
    return { key, owned };
  } catch (error) {
    STORE.delete(key);
    throw error;
  }
}

export function completeAsyncCall(key: string, result: string): void {
  const rec = STORE.get(key);
  if (!rec) return;
  settleAsyncResult(rec, { status: "done", result, error: null, kind: "background_tool.completed", attempts: 0, availableAt: Date.now() });
}

export function failAsyncCall(key: string, err: unknown, kind: PendingSettlement["kind"] = "background_tool.failed"): void {
  const rec = STORE.get(key);
  if (!rec) return;
  settleAsyncResult(rec, { status: "error", result: null, error: errorMessage(err), kind, attempts: 0, availableAt: Date.now() });
}

function settleAsyncResult(record: AsyncResultRecord, settlement: PendingSettlement): void {
  if (record.owner_thread_id) {
    if (Buffer.byteLength(JSON.stringify({ result: settlement.result, error: settlement.error })) > BACKGROUND_RESULT_MAX_BYTES) {
      settlement = { ...settlement, status: "error", result: null,
        error: "Background output exceeded its durable storage budget. The operation may have completed; verify external effects before retrying.",
        kind: "background_tool.failed" };
    }
    try { finishBackgroundOperation(record.key, settlement.status, settlement.result, settlement.error, settlement.kind); }
    catch {
      settlement.attempts++;
      if (settlement.attempts < 5) {
        settlement.availableAt = Date.now() + Math.min(60_000, 1000 * 2 ** settlement.attempts);
        pendingSettlements.set(record.key, settlement);
        console.warn("[async-results] outcome settlement deferred", { key: record.key, attempt: settlement.attempts });
        return;
      }
      record.status = "error";
      record.error = "Background outcome persistence failed repeatedly. The external outcome may be unknown; do not automatically repeat the operation.";
      record.finished_at = Date.now();
      pendingSettlements.delete(record.key);
      console.error("[async-results] outcome settlement exhausted", { key: record.key });
      return;
    }
  }
  pendingSettlements.delete(record.key);
  record.status = settlement.status;
  record.result = settlement.result;
  record.error = settlement.error;
  record.exit_code = settlement.status === "done" ? exitCodeOf(settlement.result) : null;
  record.finished_at = Date.now();
  closeProgressLog(record.key);
}

export function retryAsyncResultSettlements(): void {
  for (const [key, settlement] of pendingSettlements) {
    if (settlement.availableAt > Date.now()) continue;
    const record = STORE.get(key);
    if (record) settleAsyncResult(record, settlement);
    else pendingSettlements.delete(key);
  }
}

function fromDurable(row: {
  key: string; owner_thread_id: string; tool: string; status: AsyncStatus;
  started_at: number; finished_at: number | null; result: string | null; error: string | null;
}): AsyncResultRecord {
  return { ...row, ...NO_PROGRESS, exit_code: exitCodeOf(row.result) };
}

export function getAsyncResult(key: string, threadId?: string): AsyncResultRecord | null {
  const record = STORE.get(key);
  if (record?.owner_thread_id && !backgroundResultExists(key, record.owner_thread_id)) {
    dropOrphan(key);
    return null;
  }
  if (record && (record.owner_thread_id ? record.owner_thread_id === threadId : threadId === undefined)) return record;
  const durable = threadId ? getBackgroundResult(key, threadId) : null;
  return durable ? fromDurable(durable) : null;
}

export function attachAsyncResultOwner(key: string, threadId: string): void {
  const record = STORE.get(key);
  if (!record) throw new Error("Unknown background result key");
  createBackgroundResult(key, threadId, record.tool);
  record.owner_thread_id = threadId;
}

export function consumeAsyncResult(key: string, threadId?: string): AsyncResultRecord | null {
  const rec = getAsyncResult(key, threadId);
  if (!rec) return null;
  if (threadId) getBackgroundResult(key, threadId, true);
  STORE.delete(key);
  const hadLog = !!rec.log_path;
  closeProgressLog(key, hadLog);
  if (hadLog) {
    try { fs.unlinkSync(rec.log_path!); } catch { /* already gone or still closing */ }
  }
  return rec;
}

export function listAsyncResults(threadId?: string): AsyncResultRecord[] {
  const records = new Map<string, AsyncResultRecord>();
  if (threadId) for (const record of listBackgroundResults(threadId)) records.set(record.key, fromDurable(record));
  for (const record of STORE.values()) {
    if (record.owner_thread_id && !backgroundResultExists(record.key, record.owner_thread_id)) {
      dropOrphan(record.key);
      continue;
    }
    if (record.owner_thread_id ? record.owner_thread_id === threadId : threadId === undefined) records.set(record.key, record);
  }
  return [...records.values()].sort((left, right) => right.started_at - left.started_at);
}

export function sweepExpired(ttlMs: number): number {
  const now = Date.now();
  let removed = 0;
  for (const [k, r] of STORE) {
    if (r.status === "pending" || r.finished_at == null) continue;
    if (now - r.finished_at >= ttlMs) {
      STORE.delete(k);
      closeProgressLog(k);
      removed++;
    }
  }
  return removed;
}

function enforceCap(): void {
  if (STORE.size < MAX_ENTRIES) return;
  const sorted = [...STORE.values()].sort((a, b) => a.started_at - b.started_at);
  const finished = sorted.find((r) => r.status !== "pending");
  const victim = finished ?? sorted.find((record) => !record.owner_thread_id);
  if (!victim) throw new Error("Background tool capacity reached; wait for an active call to finish");
  STORE.delete(victim.key);
  closeProgressLog(victim.key);
  if (!finished) {
    console.warn(
      `[async-results] evicted pending entry ${victim.key} (tool=${victim.tool}) ` +
      `to make room — STORE cap of ${MAX_ENTRIES} hit.`,
    );
  }
}

export function __resetStore(): void {
  for (const key of [...LOGS.keys()]) closeProgressLog(key);
  STORE.clear();
  pendingSettlements.clear();
  stopAsyncResults();
}

export function __backdateFinished(key: string, finishedAt: number): void {
  const rec = STORE.get(key);
  if (rec) rec.finished_at = finishedAt;
}
