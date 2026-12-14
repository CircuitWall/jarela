import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Cross-module acceptance check for ADR-0153 (lead-owned; see
// docs/feature-contracts/embedding-failure-recovery.json). The real indexer runs against the
// real embeddings module and a real database; only the local inference worker is scripted.
const tmpRoot = mkdtempSync(join(tmpdir(), "jarela-test-embed-retry-"));
process.env.JARELA_DB_DIR = tmpRoot;
afterAll(() => {
  try { rmSync(tmpRoot, { recursive: true, force: true }); } catch { /* Windows may hold the dir */ }
});

const localEmbedSpy = vi.fn();
vi.mock("@/lib/embeddings/local", () => ({
  embedLocally: (texts: string[], task: string) => localEmbedSpy(texts, task),
}));
vi.mock("@/lib/providers", () => ({ getProvider: () => ({ embed: vi.fn() }) }));
vi.mock("@/lib/stores/model-config", () => ({
  getModelConfig: () => null,
  getDefaultModelConfig: () => null,
  listModelConfigs: () => [],
  getModelParams: () => ({}),
}));

const { backfillSourceEmbeddings } = await import("./indexer");
const { setLocalEmbeddingsEnabled } = await import("@/lib/stores/app-settings");
const { _resetEmbeddingCache } = await import("@/lib/embeddings");
const { getDb } = await import("@/lib/db");
const { createDocumentSource } = await import("@/lib/stores/document-sources");

const DAY_MS = 24 * 60 * 60 * 1000;
const URL_BUG = 'The "path" argument must be of type string or an instance of URL. Received an instance of URL';
const EMPTY_TEXT = "cannot embed empty text with the local model";

function infrastructureError(): Error {
  return Object.assign(new TypeError(URL_BUG), { code: "ERR_INVALID_ARG_TYPE" });
}

let sourceId = "";
let documentId = "";
let nextChunk = 0;

function seedChunk(text: string, failure?: { agoMs: number; error: string }): string {
  const id = `chunk-${nextChunk++}`;
  getDb().prepare(
    `INSERT INTO document_chunks (id, document_id, chunk_index, text, start_offset, end_offset, embed_failed_at, embed_error)
     VALUES (?, ?, ?, ?, 0, ?, ?, ?)`,
  ).run(
    id, documentId, nextChunk, text, text.length,
    failure ? new Date(Date.now() - failure.agoMs).toISOString() : null,
    failure ? failure.error : null,
  );
  return id;
}

function chunkRow(id: string): { embedded: boolean; failedAt: string | null; error: string | null } {
  const row = getDb().prepare("SELECT embedding, embed_failed_at, embed_error FROM document_chunks WHERE id=?")
    .get(id) as { embedding: unknown; embed_failed_at: string | null; embed_error: string | null };
  return { embedded: row.embedding !== null, failedAt: row.embed_failed_at, error: row.embed_error };
}

beforeEach(() => {
  getDb().prepare("DELETE FROM document_chunks").run();
  getDb().prepare("DELETE FROM documents").run();
  getDb().prepare("DELETE FROM document_sources").run();
  localEmbedSpy.mockReset();
  _resetEmbeddingCache();
  setLocalEmbeddingsEnabled(true);
  sourceId = createDocumentSource({ path: tmpRoot, label: null }).id;
  documentId = "doc-1";
  getDb().prepare(
    `INSERT INTO documents (id, source_id, path, rel_path, mtime_ms, size_bytes, content_hash, last_indexed_at, chunk_count)
     VALUES (?, ?, ?, ?, 0, 0, 'hash', ?, 0)`,
  ).run(documentId, sourceId, join(tmpRoot, "doc.txt"), "doc.txt", new Date().toISOString());
  nextChunk = 0;
});

describe("embedding failures are terminal only when the chunk is at fault", () => {
  it("keeps chunks retryable when the local backend fails with an infrastructure error", async () => {
    const ids = [seedChunk("alpha"), seedChunk("beta"), seedChunk("gamma")];
    localEmbedSpy.mockRejectedValue(infrastructureError());

    const result = await backfillSourceEmbeddings(sourceId);

    expect(result.embedded).toBe(0);
    for (const id of ids) expect(chunkRow(id)).toMatchObject({ embedded: false, failedAt: null });
  });

  it("marks a chunk terminal when the local model reports the input itself is unusable", async () => {
    const id = seedChunk("   ");
    localEmbedSpy.mockRejectedValue(new Error(EMPTY_TEXT));

    await backfillSourceEmbeddings(sourceId);

    expect(chunkRow(id)).toMatchObject({ embedded: false, error: EMPTY_TEXT });
    expect(chunkRow(id).failedAt).not.toBeNull();
  });
});

describe("chunks frozen by an earlier failure", () => {
  it("are retried after the cooldown unless the failure was the chunk's own", async () => {
    const frozenByBug = seedChunk("frozen by the bug", { agoMs: 8 * DAY_MS, error: URL_BUG });
    const recentBug = seedChunk("failed yesterday", { agoMs: 1 * DAY_MS, error: URL_BUG });
    const emptyText = seedChunk("empty text", { agoMs: 8 * DAY_MS, error: EMPTY_TEXT });
    const providerFailure = seedChunk("old provider failure", { agoMs: 8 * DAY_MS, error: "Example Provider (embeddings) 400: not available" });
    localEmbedSpy.mockImplementation(async (texts: string[]) => texts.map(() => [0.1, 0.2]));

    await backfillSourceEmbeddings(sourceId);

    expect(chunkRow(frozenByBug)).toMatchObject({ embedded: true, failedAt: null, error: null });
    expect(chunkRow(providerFailure)).toMatchObject({ embedded: true, failedAt: null });
    expect(chunkRow(recentBug)).toMatchObject({ embedded: false, error: URL_BUG });
    expect(chunkRow(recentBug).failedAt).not.toBeNull();
    expect(chunkRow(emptyText)).toMatchObject({ embedded: false, error: EMPTY_TEXT });
    expect(chunkRow(emptyText).failedAt).not.toBeNull();
  });
});

describe("a large document is embedded in bounded slices", () => {
  it("sends at most 100 chunks per call and saves each slice before the next one starts", async () => {
    for (let index = 0; index < 250; index++) seedChunk(`chunk-text-${index}`);
    const sizes: number[] = [];
    let savedBeforeThirdSlice = -1;
    localEmbedSpy.mockImplementation(async (texts: string[]) => {
      sizes.push(texts.length);
      if (texts.includes("chunk-text-200") && savedBeforeThirdSlice < 0) {
        savedBeforeThirdSlice = Number((getDb().prepare(
          "SELECT COUNT(*) AS n FROM document_chunks WHERE embedding IS NOT NULL",
        ).get() as { n: number }).n);
      }
      return texts.map(() => [0.3, 0.4]);
    });

    const result = await backfillSourceEmbeddings(sourceId);

    expect(result.embedded).toBe(250);
    expect(Math.max(...sizes)).toBeLessThanOrEqual(100);
    expect(sizes.length).toBeGreaterThanOrEqual(3);
    expect(savedBeforeThirdSlice).toBe(200);
  });
});
