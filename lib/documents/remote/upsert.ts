// Shared upsert path for remote document sources (ADR-0026). Remote items
// have no mtime or filesystem path: the upstream `updated` timestamp plays
// the mtime role and each item gets a stable synthetic `path` (`jira://KEY`,
// `confluence://pageId`). The rest matches local documents, so
// searchDocuments works unchanged.

import { randomUUID, createHash } from "node:crypto";
import { getDb } from "@/lib/db";
import { withDbTransaction } from "@/lib/db/transaction";
import { chunkText } from "../chunker";
import { embedInsertedChunks, hashContent, replaceDocumentChunks } from "../indexer";

export interface RemoteDocInput {
  /** Stable synthetic path, e.g. "jira://ABC-123" or "confluence://12345". */
  path: string;
  /** Title shown in retrieval results; stored in `rel_path` (no schema change). */
  title: string;
  /** ISO timestamp of the upstream `updated` field, stored in `mtime_ms`. */
  externalUpdatedAt: string;
  /** Plain-text body to chunk + embed, already flattened by the caller. */
  text: string;
}

// Map an ISO string to a stable integer for the existing `mtime_ms` column.
// An unparseable string falls back to a deterministic hash so repeated calls
// still produce the same value.
function isoToMtime(iso: string): number {
  const t = Date.parse(iso);
  if (Number.isFinite(t)) return t;
  return createHash("sha1").update(iso).digest().readUInt32BE(0);
}

export interface UpsertResult {
  status: "unchanged" | "added" | "updated";
  /** Total chunks produced for this document (0 when unchanged). */
  chunks: number;
  /** Chunks that successfully got an embedding vector. */
  embedded: number;
  /** First embed error seen for this document, if any. */
  embedError: string | null;
}

/**
 * Insert-or-update a single remote document. Returns whether anything
 * actually changed so the caller can update incremental-sync counters.
 * Re-chunks + re-embeds when content changed; otherwise just touches
 * the indexed-at timestamp.
 */
export async function upsertRemoteDocument(
  sourceId: string,
  input: RemoteDocInput,
): Promise<UpsertResult> {
  const db = getDb();
  const t = new Date().toISOString();
  const hash = hashContent(input.text);
  const mtime = isoToMtime(input.externalUpdatedAt);
  const existing = db.prepare("SELECT id, content_hash FROM documents WHERE source_id=? AND path=?")
    .get(sourceId, input.path) as { id: string; content_hash: string } | undefined;

  if (existing && existing.content_hash === hash) {
    db.prepare("UPDATE documents SET mtime_ms=?, last_indexed_at=? WHERE id=?")
      .run(mtime, t, existing.id);
    return { status: "unchanged", chunks: 0, embedded: 0, embedError: null };
  }

  const docId = existing?.id ?? randomUUID();
  const size = Buffer.byteLength(input.text, "utf8");

  const chunks = chunkText(input.text);

  // Row write, old-chunk delete, and new-chunk insert commit together; a
  // failure keeps the previous row and hash so the next sync retries.
  const chunkIds = withDbTransaction(() => {
    if (existing) {
      db.prepare(
        `UPDATE documents
         SET path=?, rel_path=?, mtime_ms=?, size_bytes=?, content_hash=?, last_indexed_at=?
         WHERE id=?`,
      ).run(input.path, input.title, mtime, size, hash, t, existing.id);
    } else {
      db.prepare(
        `INSERT INTO documents
         (id, source_id, path, rel_path, mtime_ms, size_bytes, content_hash, last_indexed_at, chunk_count)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0)`,
      ).run(docId, sourceId, input.path, input.title, mtime, size, hash, t);
    }
    return replaceDocumentChunks(docId, chunks);
  });

  const r = await embedInsertedChunks(chunkIds, chunks);
  return { status: existing ? "updated" : "added", ...r };
}

/**
 * Drop every indexed document for `sourceId` whose `path` isn't in the
 * keep-set; returns the count removed. Only "mirror" re-syncs call this: an
 * item missing from an incremental sync is not evidence it was deleted, and
 * stale-but-useful content beats silent holes.
 */
export function evictMissing(sourceId: string, keepPaths: Set<string>): number {
  const db = getDb();
  const rows = db.prepare("SELECT id, path FROM documents WHERE source_id=?")
    .all(sourceId) as Array<{ id: string; path: string }>;
  const del = db.prepare("DELETE FROM documents WHERE id=?");
  const missing = rows.filter((r) => !keepPaths.has(r.path));
  for (const r of missing) del.run(r.id);
  return missing.length;
}
