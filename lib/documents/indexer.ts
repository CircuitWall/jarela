// Filesystem walker + indexer for document RAG (ADR-0024). Walks each enabled
// document_source, re-chunks and re-embeds text files whose content changed,
// and evicts files removed on disk. Ingestion ceilings are configurable; the
// extension allowlist and directory denylist keep generated and binary-heavy
// trees out of the index.

import { randomUUID, createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import { join, relative, sep } from "node:path";
import { getDb } from "@/lib/db";
import { readAppRows } from "@/lib/db/read-pool";
import { withDbTransaction } from "@/lib/db/transaction";
import { getConfig } from "@/lib/env/config";
import { embedBestEffort } from "@/lib/embeddings";
import { CONTENT_FAILURE_MESSAGES, UNRECOGNIZED_FAILURE_RETRY_AFTER_MS } from "@/lib/embeddings/failure-class";
import {
  listEnabledDocumentSources,
  markSourceScanned,
  type DocumentSourceRow,
} from "@/lib/stores/document-sources";
import { chunkText, type Chunk } from "./chunker";
import { encodeEmbedding } from "./embedding-codec";
import { refreshDocumentSourceStats } from "./source-stats-cache";
import { isRemoteKind, runRemoteSource, sourceRunError, type RemoteIndexStats } from "./remote";
import { errorMessage } from "@/lib/utils/error";

// ADR-0024 records the allowlist and indexing rationale.
const ALLOWED_EXT = new Set([
  ".md", ".markdown", ".txt", ".rst", ".log",
  ".json", ".jsonc", ".yaml", ".yml", ".toml", ".ini", ".cfg", ".env",
  ".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs",
  ".py", ".rs", ".go", ".java", ".kt", ".scala", ".swift",
  ".c", ".cpp", ".cc", ".h", ".hpp",
  ".cs", ".rb", ".php", ".lua", ".pl", ".r",
  ".sh", ".bash", ".zsh", ".ps1", ".bat",
  ".html", ".htm", ".css", ".scss", ".sass", ".vue", ".svelte",
  ".sql", ".graphql", ".proto",
  ".csv", ".tsv",
]);
const SKIP_DIRS = new Set([
  "node_modules", ".git", ".hg", ".svn", ".next", ".turbo", ".cache",
  "dist", "build", "out", "target", ".venv", "venv", "env",
  "__pycache__", ".pytest_cache", ".mypy_cache",
  ".idea", ".vscode", ".vs",
  "coverage", ".nyc_output",
  // Vendored dependency and portable-runtime trees. One extracted app's
  // `site-packages` accounted for 158k chunks (64% of a measured index).
  // Dot-directories are already skipped by the walker; they stay listed so
  // the denylist still holds if that convention changes.
  "site-packages", "python_embeded", "vendor", "Pods", "bower_components",
  ".tox", ".nox", ".gradle", ".nuget", ".terraform", ".cargo", ".stack-work",
]);
// Generated or bundled artefacts that pass the extension allowlist but are
// never useful as semantic documents. Lockfiles and tokenizer/vocab files were
// among the largest non-prose entries in the measured corpus.
const SKIP_FILE_NAMES = new Set([
  "tokenizer.json", "vocab.json", "merges.txt",
]);
const SKIP_FILE_PATTERNS: readonly RegExp[] = [
  /\.min\.(?:js|css)$/i,
  /\.map$/i,
  /\.pb\.go$/i,
  /-lock\.(?:json|ya?ml)$/i,
];
// Per-call cap so a freshly-added source with thousands of files doesn't
// block the scheduler tick for minutes. Subsequent ticks pick up the rest.
const MAX_INDEX_PER_TICK_PER_SOURCE = 50;

export { ALLOWED_EXT, SKIP_DIRS, SKIP_FILE_NAMES, SKIP_FILE_PATTERNS };

/** True for generated/bundled filenames the indexer should not ingest. */
export function isSkippedFileName(name: string): boolean {
  if (SKIP_FILE_NAMES.has(name)) return true;
  return SKIP_FILE_PATTERNS.some((pattern) => pattern.test(name));
}

export function lowerExt(name: string): string {
  const i = name.lastIndexOf(".");
  return i < 0 ? "" : name.slice(i).toLowerCase();
}

export function isLikelyBinary(buf: Buffer): boolean {
  const len = Math.min(buf.length, 4096);
  if (len === 0) return false;
  let suspicious = 0;
  for (let i = 0; i < len; i++) {
    const b = buf[i];
    // NUL byte = almost certainly binary.
    if (b === 0) return true;
    // Outside printable ASCII + common whitespace and not high-bit UTF-8.
    if (b < 0x09 || (b > 0x0d && b < 0x20)) suspicious++;
  }
  return suspicious / len > 0.05;
}

export interface FileEntry {
  abs: string;
  rel: string;
  mtime_ms: number;
  size: number;
}

async function walk(root: string): Promise<{ files: FileEntry[]; truncated: boolean }> {
  const out: FileEntry[] = [];
  const { docMaxFileBytes, docMaxFilesPerSource } = getConfig();
  const walkLimit = docMaxFilesPerSource + 1;
  // Cloud-synced filesystems (OneDrive's macOS file provider in particular)
  // can re-emit the same readdir entry during sync, sometimes in a different
  // Unicode normalization. Without dedupe the second visit would trip the
  // UNIQUE(source_id, path) constraint on `documents`.
  const seen = new Set<string>();
  async function visit(dir: string): Promise<void> {
    if (out.length >= walkLimit) return;
    let entries: import("node:fs").Dirent[];
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (out.length >= walkLimit) return;
      // Dot-dirs are hidden (pick a more specific subdirectory to index one);
      // dot-files like .env and .gitignore stay text candidates.
      const candidate = e.isDirectory()
        ? !e.name.startsWith(".") && !SKIP_DIRS.has(e.name)
        : e.isFile() && ALLOWED_EXT.has(lowerExt(e.name)) && !isSkippedFileName(e.name);
      const abs = join(dir, e.name);
      if (!candidate || seen.has(abs)) continue;
      seen.add(abs);
      if (e.isDirectory()) {
        await visit(abs);
      } else {
        let st;
        try { st = await fs.stat(abs); } catch { continue; }
        if (st.size > docMaxFileBytes) continue;
        out.push({
          abs,
          rel: relative(root, abs).split(sep).join("/"),
          mtime_ms: Math.floor(st.mtimeMs),
          size: st.size,
        });
      }
    }
  }
  await visit(root);
  return {
    files: out.slice(0, docMaxFilesPerSource),
    truncated: out.length > docMaxFilesPerSource,
  };
}

interface IndexedDocRow {
  id: string;
  path: string;
  mtime_ms: number;
  size_bytes: number;
  content_hash: string;
}

function listIndexedDocs(sourceId: string): Promise<IndexedDocRow[]> {
  // A source can hold tens of thousands of documents (1.2s measured on a 43k
  // document source), so the diff read runs on the worker pool.
  return readAppRows<IndexedDocRow>(
    "SELECT id, path, mtime_ms, size_bytes, content_hash FROM documents WHERE source_id=?",
    [sourceId],
  );
}

function listUnembeddedChunks(documentId: string): Promise<Array<{ id: string; text: string }>> {
  // Per-document and index-backed, but a large document can hold thousands of
  // chunks (0.6s measured): keep it off the writer. A terminal failure is
  // retried once after the retry window unless it was the chunk's own (ADR-0153).
  const cutoff = new Date(Date.now() - UNRECOGNIZED_FAILURE_RETRY_AFTER_MS).toISOString();
  const marks = CONTENT_FAILURE_MESSAGES.map(() => "?").join(", ");
  return readAppRows<{ id: string; text: string }>(
    `SELECT id, text
     FROM document_chunks
     WHERE document_id=? AND embedding IS NULL
       AND (embed_failed_at IS NULL
         OR (embed_failed_at < ? AND (embed_error IS NULL OR embed_error NOT IN (${marks}))))
     ORDER BY chunk_index ASC`,
    [documentId, cutoff, ...CONTENT_FAILURE_MESSAGES],
  );
}

async function backfillDocumentEmbeddings(documentId: string): Promise<{ missing: number; embedded: number; embedError: string | null }> {
  const rows = await listUnembeddedChunks(documentId);
  if (rows.length === 0) return { missing: 0, embedded: 0, embedError: null };
  const { embedded, error } = await embedChunks(rows.map((r) => r.id), rows.map((r) => r.text));
  return { missing: rows.length, embedded, embedError: error };
}

export function clearSourceEmbeddings(sourceId: string): number {
  return Number(getDb().prepare(
    `UPDATE document_chunks
     SET embedding=NULL, embedding_model_signature=NULL, embed_failed_at=NULL, embed_error=NULL
     WHERE document_id IN (SELECT id FROM documents WHERE source_id=?)`,
  ).run(sourceId).changes);
}

export async function backfillSourceEmbeddings(sourceId: string): Promise<{
  chunks: number;
  embedded: number;
  failed: number;
  error: string | null;
}> {
  const docs = getDb().prepare("SELECT id FROM documents WHERE source_id=? ORDER BY id")
    .all(sourceId) as Array<{ id: string }>;
  let chunks = 0;
  let embedded = 0;
  let error: string | null = null;
  for (const doc of docs) {
    const result = await backfillDocumentEmbeddings(doc.id);
    chunks += result.missing;
    embedded += result.embedded;
    error ??= result.embedError;
  }
  return { chunks, embedded, failed: chunks - embedded, error };
}

// Chunks per embedBestEffort call. Each slice is saved before the next starts, so a restart
// keeps a long document's progress (ADR-0153).
const EMBED_SLICE = 100;

/**
 * Embeds chunk texts best-effort (embedBestEffort retries and halves batches
 * internally, so one bad input or a transient 429 doesn't drop the whole
 * set), persists whichever vectors came back, and marks terminal failures so
 * `listUnembeddedChunks` stops resubmitting them on every future tick. Works in
 * slices of `EMBED_SLICE`; stops at the first slice that made no progress (embedded
 * none and marked none terminal: an outage or a retryable failure).
 */
async function embedChunks(chunkIds: string[], texts: string[]): Promise<{ embedded: number; error: string | null }> {
  let embedded = 0;
  let error: string | null = null;
  for (let start = 0; start < chunkIds.length; start += EMBED_SLICE) {
    const slice = await embedSlice(chunkIds.slice(start, start + EMBED_SLICE), texts.slice(start, start + EMBED_SLICE));
    embedded += slice.embedded;
    error ??= slice.error;
    if (slice.embedded + slice.marked === 0) break;
  }
  return { embedded, error };
}

async function embedSlice(
  chunkIds: string[],
  texts: string[],
): Promise<{ embedded: number; marked: number; error: string | null }> {
  const { vectors, error, terminal, modelSignature } = await embedBestEffort(texts);
  const db = getDb();
  // A retried chunk that embeds sheds its earlier failure marks.
  const updateEmb = db.prepare(
    "UPDATE document_chunks SET embedding=?, embedding_model_signature=?, embed_failed_at=NULL, embed_error=NULL WHERE id=?",
  );
  const markFailed = db.prepare("UPDATE document_chunks SET embed_failed_at=?, embed_error=? WHERE id=?");
  const now = new Date().toISOString();
  let embedded = 0;
  let marked = 0;
  // One transaction per slice: node:sqlite commits synchronously, so a batch
  // of a few thousand separate UPDATEs blocks the event loop for seconds.
  withDbTransaction(() => {
    for (let i = 0; i < chunkIds.length; i++) {
      const v = vectors[i];
      if (v != null) {
        updateEmb.run(encodeEmbedding(v), modelSignature ?? null, chunkIds[i]);
        embedded++;
      } else if (terminal[i]) {
        markFailed.run(now, error, chunkIds[i]);
        marked++;
      }
    }
  });
  return { embedded, marked, error };
}

export async function readTextFile(abs: string): Promise<string | null> {
  let buf: Buffer;
  try { buf = await fs.readFile(abs); } catch { return null; }
  if (isLikelyBinary(buf)) return null;
  return buf.toString("utf8");
}

export function hashContent(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

interface IndexStats {
  scanned: number;
  added: number;
  updated: number;
  removed: number;
  unchanged: number;
  errors: number;
  embed_failed?: number;
  embed_error?: string | null;
}

export async function indexSource(
  source: DocumentSourceRow,
  opts?: { maxFiles?: number; forceReembed?: boolean },
): Promise<IndexStats> {
  const stats: IndexStats = { scanned: 0, added: 0, updated: 0, removed: 0, unchanged: 0, errors: 0 };
  const db = getDb();
  let lastError: string | null = null;
  let embedFailed = 0;
  let embedError: string | null = null;

  const { files, truncated } = await walk(source.path);
  stats.scanned = files.length;

  const indexed = new Map((await listIndexedDocs(source.id)).map((row) => [row.path, row]));
  const onDisk = new Set<string>(files.map((f) => f.abs));

  // Drop entries whose file is gone. A truncated walk did not see every file.
  for (const [path, row] of indexed.entries()) {
    if (!truncated && !onDisk.has(path)) {
      db.prepare("DELETE FROM documents WHERE id=?").run(row.id);
      stats.removed++;
    }
  }

  const maxThisRun = opts?.maxFiles ?? MAX_INDEX_PER_TICK_PER_SOURCE;
  let processed = 0;
  for (const f of files) {
    if (processed >= maxThisRun) break;
    const existing = indexed.get(f.abs);
    let unchanged = false;
    try {
      const metadataUnchanged = existing?.mtime_ms === f.mtime_ms && existing?.size_bytes === f.size;
      let content: { text: string; hash: string } | null = null;
      if (!metadataUnchanged || opts?.forceReembed) {
        const text = await readTextFile(f.abs);
        if (text === null) continue;
        content = { text, hash: hashContent(text) };
      }

      unchanged = !!existing && !opts?.forceReembed
        && (metadataUnchanged || existing.content_hash === content?.hash);
      if (existing && unchanged) {
        if (!metadataUnchanged) {
          db.prepare("UPDATE documents SET mtime_ms=?, size_bytes=?, last_indexed_at=? WHERE id=?")
            .run(f.mtime_ms, f.size, new Date().toISOString(), existing.id);
        }
        // Missing embeddings still need backfill even when content is unchanged.
        const r = await backfillDocumentEmbeddings(existing.id);
        if (r.missing > 0) {
          embedFailed += Math.max(r.missing - r.embedded, 0);
          if (r.embedError && !embedError) embedError = r.embedError;
          processed++;
        }
      } else if (content) {
        const r = await upsertLocalDocument(source.id, f, content.text, content.hash, existing?.id);
        embedFailed += r.chunks - r.embedded;
        if (r.embedError && !embedError) embedError = r.embedError;
        processed++;
        if (existing) stats.updated++;
        else stats.added++;
      }
    } catch (err) {
      lastError = errorMessage(err);
      stats.errors++;
    }
    if (unchanged) stats.unchanged++;
  }

  if (embedFailed > 0) {
    stats.embed_failed = embedFailed;
    stats.embed_error = embedError;
  }
  markSourceScanned(source.id, sourceRunError(lastError, embedFailed, embedError));
  return stats;
}

/**
 * Upsert one local document row and replace its chunks; shared with the
 * watcher path. The row update, old-chunk delete, and new-chunk insert commit
 * as one transaction, so a failure leaves the previous row, hash, and chunks
 * intact and the next scan retries. Chunking runs before the transaction and
 * embedding after it.
 */
export async function upsertLocalDocument(
  sourceId: string,
  f: FileEntry,
  text: string,
  hash: string,
  existingId: string | undefined,
): Promise<{ chunks: number; embedded: number; embedError: string | null }> {
  const db = getDb();
  const t = new Date().toISOString();
  const chunks = chunkText(text);

  const chunkIds = withDbTransaction(() => {
    const docId = existingId ?? randomUUID();
    // The sweep and a mid-sweep watcher firing can both see "no existing row"
    // and race to INSERT the same (source_id, path). REPLACE INTO is unsafe
    // (ON DELETE CASCADE would drop every chunk on each call), so insert with
    // ON CONFLICT DO NOTHING; on a lost race adopt the winner's id and
    // overwrite it so the latest content still wins.
    let replaceId = existingId;
    if (!replaceId) {
      const info = db.prepare(
        `INSERT INTO documents
         (id, source_id, path, rel_path, mtime_ms, size_bytes, content_hash, last_indexed_at, chunk_count)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0)
         ON CONFLICT(source_id, path) DO NOTHING`,
      ).run(docId, sourceId, f.abs, f.rel, f.mtime_ms, f.size, hash, t);
      if (info.changes === 0) {
        replaceId = (db.prepare("SELECT id FROM documents WHERE source_id=? AND path=?")
          .get(sourceId, f.abs) as { id: string } | undefined)?.id;
      }
    }
    if (replaceId) {
      // The race winner's row already has this path, so setting it is a no-op there.
      db.prepare(
        `UPDATE documents
         SET path=?, rel_path=?, mtime_ms=?, size_bytes=?, content_hash=?, last_indexed_at=?
         WHERE id=?`,
      ).run(f.abs, f.rel, f.mtime_ms, f.size, hash, t, replaceId);
    }
    return replaceDocumentChunks(replaceId ?? docId, chunks);
  });

  return embedInsertedChunks(chunkIds, chunks);
}

/**
 * Replace a document's chunks with `chunks` (embedding NULL) and set
 * `chunk_count`. Synchronous and free of IO so callers run it inside the same
 * `withDbTransaction` as their row write; a per-row commit of a few thousand
 * inserts blocked the loop for ~1s per document. Embed afterwards with
 * `embedInsertedChunks`. Shared by the local sweep, watcher firings, and
 * remote upserts.
 */
export function replaceDocumentChunks(documentId: string, chunks: Chunk[]): string[] {
  const db = getDb();
  db.prepare("DELETE FROM document_chunks WHERE document_id=?").run(documentId);
  // Insert chunks without embeddings first: substring recall makes them
  // useful immediately, before the embed batch returns.
  const insertChunk = db.prepare(
    `INSERT INTO document_chunks
     (id, document_id, chunk_index, text, start_offset, end_offset, embedding)
     VALUES (?, ?, ?, ?, ?, ?, NULL)`,
  );
  const chunkIds: string[] = [];
  for (let i = 0; i < chunks.length; i++) {
    const id = randomUUID();
    chunkIds.push(id);
    insertChunk.run(id, documentId, i, chunks[i].text, chunks[i].start_offset, chunks[i].end_offset);
  }
  db.prepare("UPDATE documents SET chunk_count=? WHERE id=?").run(chunks.length, documentId);
  return chunkIds;
}

/**
 * Best-effort embed of chunks written by `replaceDocumentChunks`. Returns
 * counts so callers can aggregate embed failures up to the source row.
 */
export async function embedInsertedChunks(
  chunkIds: string[],
  chunks: Chunk[],
): Promise<{ chunks: number; embedded: number; embedError: string | null }> {
  if (chunks.length === 0) return { chunks: 0, embedded: 0, embedError: null };
  const { embedded, error } = await embedChunks(chunkIds, chunks.map((c) => c.text));
  return { chunks: chunks.length, embedded, embedError: error };
}

export async function indexAllSources(opts?: { maxFilesPerSource?: number }): Promise<{
  source_id: string;
  path: string;
  stats: IndexStats | RemoteIndexStats;
}[]> {
  const out: { source_id: string; path: string; stats: IndexStats | RemoteIndexStats }[] = [];
  for (const s of listEnabledDocumentSources()) {
    try {
      // Remote sources (ADR-0026) have no mtime; their per-kind handler keeps
      // an incremental cursor in document_sources.last_cursor.
      const stats = isRemoteKind(s.kind)
        ? await runRemoteSource(s)
        : await indexSource(s, { maxFiles: opts?.maxFilesPerSource });
      out.push({ source_id: s.id, path: s.path, stats });
    } catch (err) {
      const msg = errorMessage(err);
      markSourceScanned(s.id, msg);
      console.error("[documents] index failed for", s.path, msg);
    }
  }
  // The prompt and sources UI read cached counters; recompute them off-thread
  // now that the corpus changed.
  if (out.length > 0) {
    await refreshDocumentSourceStats().catch(() => undefined);
  }
  return out;
}
