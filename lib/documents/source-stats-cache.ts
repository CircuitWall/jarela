// Cached document-source statistics.
//
// Counting the corpus synchronously cost 0.3–2.2s per source (244k chunks on a
// live database), and the system prompt asked for the counts on every agent
// turn, freezing the process for ~3s. The counts are only advertising, so
// they are computed on the read-only worker pool and served from memory: the
// prompt reads the snapshot, the HTTP route refreshes it first.

import { readAppRows } from "@/lib/db/read-pool";
import { getOrCreateGlobal } from "@/lib/utils/global-state";
import type { DocumentSourceStats } from "@/api/document-sources";

// Both counters stay on `documents`: its row count and the maintained
// `chunk_count` column. Never join `document_chunks` here — counting that
// table reads every embedding (~3.4 s on a 244k-chunk install).
const SOURCE_STATS_QUERY = `
  SELECT s.id AS source_id, COUNT(d.id) AS document_count,
         COALESCE(SUM(d.chunk_count), 0) AS chunk_count
  FROM document_sources s
  LEFT JOIN documents d ON d.source_id = s.id
  GROUP BY s.id`;

// ~35 ms on the read pool for a 51k-document corpus; refreshed behind requests.
const DEFAULT_REFRESH_TTL_MS = 5 * 60_000;

interface StatsSnapshot {
  computed_at: number | null;
  by_source: Map<string, DocumentSourceStats>;
  refreshing: Promise<void> | null;
}

function snapshot(): StatsSnapshot {
  return getOrCreateGlobal<StatsSnapshot>("__jarela_document_source_stats", () => ({
    computed_at: null,
    by_source: new Map(),
    refreshing: null,
  }));
}

function stats(sourceId: string, documents: unknown = 0, chunks: unknown = 0): DocumentSourceStats {
  return { source_id: sourceId, document_count: Number(documents) || 0, chunk_count: Number(chunks) || 0 };
}

/**
 * Recompute every source's counters on the read pool. Concurrent callers share
 * one in-flight refresh. Errors leave the previous snapshot in place.
 */
export function refreshDocumentSourceStats(): Promise<void> {
  const state = snapshot();
  if (state.refreshing) return state.refreshing;
  state.refreshing = (async () => {
    try {
      const rows = await readAppRows<DocumentSourceStats>(SOURCE_STATS_QUERY);
      state.by_source = new Map(rows.map((row) => [
        row.source_id,
        stats(row.source_id, row.document_count, row.chunk_count),
      ]));
      state.computed_at = Date.now();
    } catch (error) {
      console.warn("[documents] source stats refresh failed:", error);
      throw error;
    } finally {
      state.refreshing = null;
    }
  })();
  return state.refreshing;
}

/** Cached counters for one source, or null before the first refresh. */
export function cachedDocumentSourceStats(sourceId: string): DocumentSourceStats | null {
  return snapshot().by_source.get(sourceId) ?? null;
}

/** Milliseconds since the snapshot was computed, or null before the first one. */
export function documentSourceStatsAgeMs(): number | null {
  const computed = snapshot().computed_at;
  return computed === null ? null : Date.now() - computed;
}

/** Async, authoritative read for HTTP handlers: refresh, then return. */
export async function documentSourceStatsAsync(sourceId: string): Promise<DocumentSourceStats> {
  await refreshForRequest();
  return cachedDocumentSourceStats(sourceId) ?? stats(sourceId);
}

/**
 * Request-path refresh. A snapshot already exists → trigger a background
 * refresh when it is stale and answer from the current one immediately.
 * No snapshot yet (first request after boot, boot's own refresh still
 * running) → wait for it once, because answering zeros is worse than one
 * slow first load.
 */
export async function refreshForRequest(ttlMs = DEFAULT_REFRESH_TTL_MS): Promise<void> {
  const age = documentSourceStatsAgeMs();
  if (age === null) {
    await refreshQuietly();
    return;
  }
  if (age > ttlMs && !snapshot().refreshing) {
    void refreshDocumentSourceStats().catch(() => undefined);
  }
}

/**
 * Prompt-path warm-up: synchronous prompt builds omit the "Indexed documents"
 * section without a snapshot, so request one instead of waiting for a sources
 * route visit. Returns whether a refresh was started.
 */
export function warmDocumentSourceStatsIfMissing(): boolean {
  if (documentSourceStatsAgeMs() !== null) return false;
  void refreshDocumentSourceStats().catch(() => undefined);
  return true;
}

/**
 * Refresh for request paths that must not fail on a pool error: a stale
 * snapshot (or zeros) is better than a 500 on the sources page.
 */
export async function refreshQuietly(): Promise<void> {
  await refreshDocumentSourceStats().catch(() => undefined); // keep the previous snapshot
}

/** Test seam. */
export function __resetDocumentSourceStatsForTests(): void {
  const state = snapshot();
  state.by_source = new Map();
  state.computed_at = null;
  state.refreshing = null;
}
