// Document-index lifecycle (ADR-0133): purge a source's index (keeping the
// source row), opt-in retention for disabled sources, index inventory, and
// space reclamation (bounded incremental vacuum plus the one-time full VACUUM
// that switches an existing database to incremental auto-vacuum).
//
// The write connection is synchronous, so deleting 177k chunks (measured on a
// live install) on it would freeze every handler and stream. Maintenance
// writes run on a dedicated writer worker pool, one action at a time, and
// reclaim yields between batches. The full VACUUM runs in a `node:sqlite`
// child process instead (ADR-0143): a second SQLite build on the same file in
// this process is the mixed-build corruption hazard of issue #1090.

import { promises as fs } from "node:fs";
import { dirname } from "node:path";
import type sqlite3Type from "@appthreat/sqlite3";
import { DB_PATH, getDb } from "@/lib/db";
import { readAppRows } from "@/lib/db/read-pool";
import { getOrCreateGlobal } from "@/lib/utils/global-state";
import { errorMessage } from "@/lib/utils/error";
import {
  getDocumentIndexLifecycleSettings,
  setDocumentIndexLifecycleSettings,
} from "@/lib/stores/app-settings";
import { listDocumentSources, type DocumentSourceRow } from "@/lib/stores/document-sources";
import type {
  DocumentIndexAutoVacuum,
  DocumentIndexInventory,
  DocumentIndexLifecycleSettings,
  DocumentIndexMaintenanceActionName,
  DocumentIndexMaintenanceStatus,
} from "@/api/document-lifecycle";
import { decodeEmbedding, encodeEmbedding } from "./embedding-codec";
import { refreshDocumentSourceStats } from "./source-stats-cache";
import { runVacuumChild, type VacuumChildResult } from "./vacuum-child";

type MaintenancePool = Awaited<ReturnType<typeof sqlite3Type.pool>>;

const DAY_MS = 24 * 60 * 60 * 1000;
const RECLAIM_BATCH_PAGES = 2_000;
const RECLAIM_YIELD_MS = 20;
const DEFAULT_RECLAIM_BUDGET_MS = 60_000;
const POST_PURGE_RECLAIM_BUDGET_MS = 30_000;
const SCHEDULER_RECLAIM_BUDGET_MS = 10_000;
const COMPACTION_HINT = "Run database compaction to return the freed pages to the filesystem.";

// ── Writer worker pool ──

interface LifecycleRuntime {
  pool: Promise<MaintenancePool> | null;
  status: DocumentIndexMaintenanceStatus;
  current: Promise<void> | null;
  // The app connection caches some file-header pragmas for its lifetime, so
  // remember a mode we enabled in this process until the next restart.
  autoVacuumOverride: DocumentIndexAutoVacuum | null;
}

const runtime = getOrCreateGlobal<LifecycleRuntime>("__jarela_document_index_lifecycle", () => ({
  pool: null,
  status: emptyStatus(),
  current: null,
  autoVacuumOverride: null,
}));

function emptyStatus(): DocumentIndexMaintenanceStatus {
  return {
    running: false,
    action: null,
    started_at: null,
    finished_at: null,
    summary: null,
    error: null,
  };
}

function maintenancePool(): Promise<MaintenancePool> {
  if (!runtime.pool) {
    runtime.pool = import("@appthreat/sqlite3")
      .then(async ({ default: sqlite3 }) => {
        const pool = await sqlite3.pool(DB_PATH, { readers: 0, walMode: true, busyTimeout: 5000 });
        // The pool cannot use applyConnectionPragmas (ADR-0124); replicate the
        // one pragma this connection's deletes depend on. Deletes also list
        // chunks explicitly, so a lost setting cannot orphan rows.
        await pool.exec("PRAGMA foreign_keys = ON");
        return pool;
      })
      .catch((error: unknown) => {
        runtime.pool = null;
        throw error;
      });
  }
  return runtime.pool;
}

/** Close the maintenance writer during shutdown and between isolated tests. */
export async function closeDocumentIndexMaintenancePool(): Promise<void> {
  const current = runtime.pool;
  runtime.pool = null;
  if (current) await (await current).close();
}

function firstNumber(row: Record<string, unknown> | undefined): number {
  const value = row ? Object.values(row)[0] : 0;
  return typeof value === "number" ? value : Number(value) || 0;
}

async function poolPragma(pool: MaintenancePool, name: string): Promise<number> {
  return firstNumber(await pool.get(`PRAGMA ${name}`));
}

function pragmaNumber(db: ReturnType<typeof getDb>, name: string): number {
  return firstNumber(db.prepare(`PRAGMA ${name}`).get() as Record<string, unknown> | undefined);
}

/** A finite requested batch size clamped to [1, max], else the default. */
function batchSize(requested: number | undefined, fallback: number, max: number): number {
  return typeof requested === "number" && Number.isFinite(requested)
    ? Math.max(1, Math.min(Math.floor(requested), max))
    : fallback;
}

function autoVacuumName(value: number): DocumentIndexAutoVacuum {
  return value === 2 ? "incremental" : value === 1 ? "full" : "none";
}

// ── Inventory and settings ──

export interface DocumentIndexLifecycleState {
  settings: DocumentIndexLifecycleSettings;
  inventory: DocumentIndexInventory;
  status: DocumentIndexMaintenanceStatus;
}

/** Cheap index inventory: header pragmas plus a `documents` aggregate, never `document_chunks`. */
export async function getDocumentIndexInventory(): Promise<DocumentIndexInventory> {
  const db = getDb();
  const pageSize = pragmaNumber(db, "page_size");
  const pageCount = pragmaNumber(db, "page_count");
  const freelist = pragmaNumber(db, "freelist_count");
  const rows = await readAppRows<{ document_count: number; chunk_count: number }>(
    "SELECT COUNT(*) AS document_count, COALESCE(SUM(chunk_count), 0) AS chunk_count FROM documents",
  );
  return {
    document_count: Number(rows[0]?.document_count) || 0,
    chunk_count: Number(rows[0]?.chunk_count) || 0,
    size_bytes: pageSize * pageCount,
    free_bytes: pageSize * freelist,
    auto_vacuum: runtime.autoVacuumOverride ?? autoVacuumName(pragmaNumber(db, "auto_vacuum")),
  };
}

export async function readDocumentIndexLifecycleState(): Promise<DocumentIndexLifecycleState> {
  return {
    settings: getDocumentIndexLifecycleSettings(),
    inventory: await getDocumentIndexInventory(),
    status: getDocumentIndexMaintenanceStatus(),
  };
}

export function saveDocumentIndexLifecycleSettings(
  patch: Partial<DocumentIndexLifecycleSettings>,
): DocumentIndexLifecycleSettings {
  return setDocumentIndexLifecycleSettings(patch);
}

export function getDocumentIndexMaintenanceStatus(): DocumentIndexMaintenanceStatus {
  return { ...runtime.status };
}

// ── Purging ──

export interface PurgeSourceIndexResult {
  source_id: string;
  documents: number;
  chunks: number;
}

export interface PurgeDisabledSourcesResult {
  sources: PurgeSourceIndexResult[];
  documents: number;
  chunks: number;
}

/**
 * Delete one source's documents and chunks in a single worker transaction.
 * The `document_sources` row, its config, and the files on disk stay in place;
 * removing the `documents` rows makes the next sweep treat every file as new.
 */
async function deleteSourceIndex(sourceId: string): Promise<PurgeSourceIndexResult> {
  const pool = await maintenancePool();
  const deleted = await pool.transaction(async (tx) => {
    const chunks = await tx.write(
      "DELETE FROM document_chunks WHERE document_id IN (SELECT id FROM documents WHERE source_id=?)",
      [sourceId],
    );
    const documents = await tx.write("DELETE FROM documents WHERE source_id=?", [sourceId]);
    return { documents: Number(documents.changes) || 0, chunks: Number(chunks.changes) || 0 };
  }, { mode: "immediate" });
  return { source_id: sourceId, ...deleted };
}

function purgeTotals(sources: PurgeSourceIndexResult[]): { documents: number; chunks: number } {
  return {
    documents: sources.reduce((sum, source) => sum + source.documents, 0),
    chunks: sources.reduce((sum, source) => sum + source.chunks, 0),
  };
}

/** Disabled sources, limited to those disabled on or before `cutoff` when given. */
function disabledSources(cutoff: string | null): DocumentSourceRow[] {
  return listDocumentSources().filter((source) => source.enabled === 0
    && (cutoff === null || (source.disabled_at !== null && source.disabled_at <= cutoff)));
}

function retentionCutoff(olderThanDays: number, now: Date): string {
  return new Date(now.getTime() - olderThanDays * DAY_MS).toISOString();
}

export async function purgeSourceIndex(sourceId: string): Promise<PurgeSourceIndexResult> {
  const result = await deleteSourceIndex(sourceId);
  await refreshDocumentSourceStats().catch(() => undefined);
  return result;
}

/**
 * Purge disabled sources. `olderThanDays: null` purges every disabled source
 * (the explicit "Purge disabled" button); a number applies the retention
 * window and skips rows whose `disabled_at` is unknown.
 */
export async function purgeDisabledSourceIndexes(opts?: {
  olderThanDays?: number | null;
  now?: Date;
}): Promise<PurgeDisabledSourcesResult> {
  const olderThanDays = opts?.olderThanDays ?? null;
  const cutoff = olderThanDays === null ? null : retentionCutoff(olderThanDays, opts?.now ?? new Date());
  const sources: PurgeSourceIndexResult[] = [];
  for (const source of disabledSources(cutoff)) sources.push(await deleteSourceIndex(source.id));
  if (sources.length > 0) await refreshDocumentSourceStats().catch(() => undefined);
  return { sources, ...purgeTotals(sources) };
}

/** Sources a retention sweep would purge right now. */
export function disabledSourcesPastRetention(
  olderThanDays: number,
  now: Date = new Date(),
): DocumentSourceRow[] {
  return olderThanDays <= 0 ? [] : disabledSources(retentionCutoff(olderThanDays, now));
}

// ── Embedding storage format (ADR-0134) ──

export interface RewriteEmbeddingFormatResult {
  scanned: number;
  rewritten: number;
  skipped: number;
  bytes_before: number;
  bytes_after: number;
  completed: boolean;
}

const REWRITE_BATCH_ROWS = 500;
const DEFAULT_REWRITE_BUDGET_MS = 60_000;

/**
 * Rewrite legacy JSON-text embeddings as float32 BLOBs in bounded worker
 * batches so search keeps working meanwhile. Resumable: a partial run returns
 * `completed: false` and the next call continues with the remaining text rows.
 */
export async function rewriteLegacyDocumentEmbeddings(opts?: {
  batchSize?: number;
  budgetMs?: number;
}): Promise<RewriteEmbeddingFormatResult> {
  const pool = await maintenancePool();
  const rowsPerBatch = batchSize(opts?.batchSize, REWRITE_BATCH_ROWS, 5_000);
  const deadline = Date.now() + (opts?.budgetMs ?? DEFAULT_REWRITE_BUDGET_MS);
  const result: RewriteEmbeddingFormatResult = {
    scanned: 0, rewritten: 0, skipped: 0, bytes_before: 0, bytes_after: 0, completed: false,
  };
  let cursor = "";
  while (Date.now() < deadline) {
    const rows = await pool.read(
      `SELECT id, embedding FROM document_chunks
        WHERE typeof(embedding)='text' AND id > ?
        ORDER BY id LIMIT ?`,
      [cursor, rowsPerBatch],
    ) as Array<{ id: string; embedding: string | Uint8Array }>;
    result.scanned += rows.length;
    if (rows.length > 0) cursor = String(rows[rows.length - 1].id);
    const updates: Array<{ id: string; blob: Uint8Array; before: number }> = [];
    for (const row of rows) {
      const vector = decodeEmbedding(row.embedding);
      if (!vector) {
        result.skipped += 1;
        continue;
      }
      const before = typeof row.embedding === "string" ? Buffer.byteLength(row.embedding, "utf8") : 0;
      updates.push({ id: String(row.id), blob: encodeEmbedding(vector), before });
    }
    if (updates.length > 0) {
      result.rewritten += await pool.transaction(async (tx) => {
        let changed = 0;
        for (const update of updates) {
          const written = await tx.write(
            "UPDATE document_chunks SET embedding=? WHERE id=? AND typeof(embedding)='text'",
            [update.blob, update.id],
          );
          if (Number(written.changes) > 0) {
            changed += 1;
            result.bytes_before += update.before;
            result.bytes_after += update.blob.byteLength;
          }
        }
        return changed;
      }, { mode: "immediate" });
    }
    if (rows.length < rowsPerBatch) {
      result.completed = true;
      break;
    }
  }
  return result;
}

// ── Space reclamation ──

export interface ReclaimIndexSpaceResult {
  auto_vacuum: DocumentIndexAutoVacuum;
  free_bytes_before: number;
  free_bytes_after: number;
  reclaimed_bytes: number;
  completed: boolean;
}

/**
 * Reclaim free pages without a full rewrite. Requires incremental auto-vacuum
 * (new databases enable it at creation; existing databases need one explicit
 * compaction). Batches bounded pages and yields between them so concurrent app
 * writes are not locked out for the whole reclaim.
 */
export async function reclaimIndexSpace(opts?: {
  budgetMs?: number;
  batchPages?: number;
}): Promise<ReclaimIndexSpaceResult> {
  const pool = await maintenancePool();
  const pageSize = await poolPragma(pool, "page_size");
  const mode = autoVacuumName(await poolPragma(pool, "auto_vacuum"));
  if (mode === "none") {
    throw new Error(
      "This database does not use incremental auto-vacuum yet. Run database compaction once to enable live space reclamation.",
    );
  }
  const freeBefore = await poolPragma(pool, "freelist_count");
  const result = (freeAfter: number, completed: boolean): ReclaimIndexSpaceResult => ({
    auto_vacuum: mode,
    free_bytes_before: freeBefore * pageSize,
    free_bytes_after: freeAfter * pageSize,
    reclaimed_bytes: Math.max(0, freeBefore - freeAfter) * pageSize,
    completed,
  });
  // Full auto-vacuum truncates freed pages at commit; there is nothing for
  // incremental_vacuum to do.
  if (mode === "full") return result(freeBefore, true);
  const batchPages = batchSize(opts?.batchPages, RECLAIM_BATCH_PAGES, 100_000);
  const deadline = Date.now() + (opts?.budgetMs ?? DEFAULT_RECLAIM_BUDGET_MS);
  let free = freeBefore;
  while (free > 0 && Date.now() < deadline) {
    await pool.exec(`PRAGMA incremental_vacuum(${Math.min(free, batchPages)})`);
    const next = await poolPragma(pool, "freelist_count");
    if (next >= free) break;
    free = next;
    await sleep(RECLAIM_YIELD_MS);
  }
  const freeAfter = await poolPragma(pool, "freelist_count");
  return result(freeAfter, freeAfter === 0);
}

export type VacuumIndexDatabaseResult = VacuumChildResult;

/**
 * One-time full VACUUM. Rewrites the file, reclaiming every free page and
 * switching existing databases to incremental auto-vacuum (the pragma only
 * takes effect across a VACUUM). Needs disk space for the compacted copy and
 * holds SQLite's write lock; callers treat it as an explicit, warned action.
 * The rewrite runs in a `node:sqlite` child that verifies the result with
 * `PRAGMA quick_check` (ADR-0143); a failed or malformed rewrite is an error.
 */
export async function vacuumIndexDatabase(): Promise<VacuumIndexDatabaseResult> {
  const pool = await maintenancePool();
  const pageSize = await poolPragma(pool, "page_size");
  const pagesBefore = await poolPragma(pool, "page_count");
  const freelistBefore = await poolPragma(pool, "freelist_count");
  const required = Math.max(0, pagesBefore - freelistBefore) * pageSize;
  const available = await availableBytes(dirname(DB_PATH));
  if (available !== null && available < required) {
    throw new Error(
      `Not enough free disk space to compact the database: ${formatBytes(available)} available, ${formatBytes(required)} required.`,
    );
  }
  const { size_bytes_before, size_bytes_after, reclaimed_bytes, auto_vacuum } = await runVacuumChild(DB_PATH);
  runtime.autoVacuumOverride = auto_vacuum;
  return { size_bytes_before, size_bytes_after, reclaimed_bytes, auto_vacuum };
}

async function availableBytes(directory: string): Promise<number | null> {
  try {
    const stats = await fs.statfs(directory);
    const available = Number(stats.bavail) * Number(stats.bsize);
    return Number.isFinite(available) ? available : null;
  } catch {
    return null; // best effort; SQLite reports the real failure
  }
}

// ── Background action runner ──

export interface MaintenanceJob {
  action: DocumentIndexMaintenanceActionName;
  source_id?: string;
  retentionDays?: number;
}

export interface MaintenanceStart {
  started: boolean;
  status: DocumentIndexMaintenanceStatus;
}

/**
 * Start one maintenance action in the background. Returns immediately with
 * `started: false` if another action is still running; callers poll
 * `getDocumentIndexMaintenanceStatus()` for the outcome.
 */
export function startDocumentIndexMaintenance(job: MaintenanceJob): MaintenanceStart {
  if (runtime.status.running) return { started: false, status: getDocumentIndexMaintenanceStatus() };
  runtime.status = { ...emptyStatus(), running: true, action: job.action, started_at: new Date().toISOString() };
  runtime.current = runMaintenance(job)
    .then((summary) => { runtime.status.summary = summary; })
    .catch((error: unknown) => { runtime.status.error = errorMessage(error); })
    .finally(() => {
      runtime.status.running = false;
      runtime.status.finished_at = new Date().toISOString();
      runtime.current = null;
    });
  return { started: true, status: getDocumentIndexMaintenanceStatus() };
}

async function runMaintenance(job: MaintenanceJob): Promise<string> {
  switch (job.action) {
    case "purge_source": {
      if (!job.source_id) throw new Error("source_id is required");
      const result = await purgeSourceIndex(job.source_id);
      return summarizePurge([result], await reclaimQuietly(POST_PURGE_RECLAIM_BUDGET_MS));
    }
    case "purge_disabled": {
      const result = await purgeDisabledSourceIndexes({ olderThanDays: null });
      return summarizePurge(result.sources, await reclaimQuietly(POST_PURGE_RECLAIM_BUDGET_MS));
    }
    case "reclaim":
      return summarizeReclaim(await reclaimIndexSpace());
    case "rewrite_embeddings": {
      const result = await rewriteLegacyDocumentEmbeddings();
      return summarizeRewrite(result, await reclaimQuietly(POST_PURGE_RECLAIM_BUDGET_MS));
    }
    case "vacuum":
      return `Compacted the database: ${formatBytes((await vacuumIndexDatabase()).reclaimed_bytes)} reclaimed.`;
    case "lifecycle": {
      const parts: string[] = [];
      if ((job.retentionDays ?? 0) > 0) {
        const result = await purgeDisabledSourceIndexes({ olderThanDays: job.retentionDays });
        if (result.sources.length > 0) parts.push(summarizePurge(result.sources, null));
      }
      const reclaimed = await reclaimQuietly(SCHEDULER_RECLAIM_BUDGET_MS);
      if (reclaimed && reclaimed.reclaimed_bytes > 0) parts.push(summarizeReclaim(reclaimed));
      return parts.length > 0 ? parts.join(" ") : "No document index maintenance was due.";
    }
  }
}

async function reclaimQuietly(budgetMs: number): Promise<ReclaimIndexSpaceResult | null> {
  try {
    return await reclaimIndexSpace({ budgetMs });
  } catch (error) {
    // Opportunistic after a purge: a database that still needs its one-time
    // compaction is reported through the inventory, not as a failed purge.
    console.warn("[documents] space reclamation skipped:", errorMessage(error));
    return null;
  }
}

function summarizePurge(
  sources: PurgeSourceIndexResult[],
  reclaimed: ReclaimIndexSpaceResult | null,
): string {
  const { documents, chunks } = purgeTotals(sources);
  if (sources.length === 0) return "No disabled sources have indexed content to purge.";
  const purged = `Purged ${chunks.toLocaleString()} chunks from ${documents.toLocaleString()} documents in ${sources.length} source${sources.length === 1 ? "" : "s"}.`;
  if (!reclaimed) return `${purged} ${COMPACTION_HINT}`;
  if (reclaimed.reclaimed_bytes === 0 && reclaimed.completed) return purged;
  return `${purged} ${summarizeReclaim(reclaimed)}`;
}

function summarizeReclaim(result: ReclaimIndexSpaceResult): string {
  const pending = result.completed ? "" : ` ${formatBytes(result.free_bytes_after)} still pending; run it again to continue.`;
  return `Reclaimed ${formatBytes(result.reclaimed_bytes)}.${pending}`;
}

function summarizeRewrite(
  result: RewriteEmbeddingFormatResult,
  reclaimed: ReclaimIndexSpaceResult | null,
): string {
  if (result.scanned === 0) return "No legacy JSON embeddings remain.";
  const skipped = result.skipped > 0 ? `; ${result.skipped.toLocaleString()} invalid rows skipped` : "";
  const base = `Rewrote ${result.rewritten.toLocaleString()} of ${result.scanned.toLocaleString()} legacy embeddings `
    + `(${formatBytes(result.bytes_before)} → ${formatBytes(result.bytes_after)})${skipped}.`;
  if (!result.completed) return `${base} Run it again to continue.`;
  if (reclaimed === null) return `${base} ${COMPACTION_HINT}`;
  return reclaimed.reclaimed_bytes > 0
    ? `${base} Reclaimed ${formatBytes(reclaimed.reclaimed_bytes)}.`
    : base;
}

/**
 * Scheduler sweep: opt-in retention for disabled sources plus a bounded
 * incremental reclaim pass. Returns whether a maintenance action started.
 */
export async function runDocumentIndexLifecycleSweep(): Promise<boolean> {
  if (runtime.status.running) return false;
  const retentionDays = getDocumentIndexLifecycleSettings().purge_disabled_after_days;
  const inventory = await getDocumentIndexInventory();
  const expired = disabledSourcesPastRetention(retentionDays).length > 0;
  const reclaimable = inventory.auto_vacuum === "incremental" && inventory.free_bytes > 0;
  if (!expired && !reclaimable) return false;
  return startDocumentIndexMaintenance({ action: "lifecycle", retentionDays }).started;
}

/** Await the in-flight maintenance action, if any. Test seam. */
export function waitForDocumentIndexMaintenance(): Promise<void> {
  return runtime.current ?? Promise.resolve();
}

/** Test seam. */
export function __resetDocumentIndexLifecycleForTests(): void {
  runtime.status = emptyStatus();
  runtime.current = null;
  runtime.autoVacuumOverride = null;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => { setTimeout(resolve, ms); });
}

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let value = bytes;
  let index = 0;
  while (value >= 1024 && index < units.length - 1) {
    value /= 1024;
    index += 1;
  }
  return `${value >= 10 || index === 0 ? value.toFixed(0) : value.toFixed(1)} ${units[index]}`;
}
