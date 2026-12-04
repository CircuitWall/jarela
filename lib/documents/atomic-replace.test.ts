import { describe, it, expect, beforeEach, afterAll, vi } from "vitest";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Isolated SQLite per run; replacing a document must be all-or-nothing, so
// failures are injected at the real chunk INSERT with a SQLite trigger rather
// than by mocking the code under test.
const tmpRoot = mkdtempSync(join(tmpdir(), "jarela-test-atomic-replace-"));
process.env.JARELA_DB_DIR = tmpRoot;
const sourceRoot = mkdtempSync(join(tmpdir(), "jarela-atomic-fixtures-"));

vi.mock("@/lib/embeddings", () => ({
  embed: vi.fn().mockResolvedValue(null),
  embedBestEffort: vi.fn(async (texts: string[]) => ({
    vectors: texts.map(() => [0.1]),
    error: null,
    failed: 0,
    terminal: texts.map(() => false),
    modelSignature: "synthetic-model",
  })),
  processMessageEmbeddingJobs: vi.fn(async () => 0),
  upsertMemoryEmbedCache: () => {},
  evictMemoryEmbedCache: () => {},
  upsertMessageEmbedCache: () => {},
  resetMessageEmbedCache: () => {},
}));

const { hashContent, indexSource, upsertLocalDocument } = await import("./indexer");
const { upsertRemoteDocument } = await import("./remote/upsert");
const { getDb } = await import("@/lib/db");
const { createDocumentSource } = await import("@/lib/stores/document-sources");

const FAIL_MARKER = "EXPLODE-ON-INSERT";
// Two paragraphs larger than half the chunk budget so the text becomes two
// chunks: the first insert succeeds and the second one (marker) throws.
const filler = (c: string) => c.repeat(2000);
const oldText = `${filler("o")}\n\n${filler("p")}`;
const newGoodText = `${filler("n")}\n\n${filler("m")}`;
const newBadText = `${filler("q")}\n\n${FAIL_MARKER}${filler("r")}`;

let sourceId: string;
let sourceRow: ReturnType<typeof createDocumentSource>;

function installChunkFailure(): void {
  getDb().exec(
    `CREATE TRIGGER IF NOT EXISTS fail_chunk_insert BEFORE INSERT ON document_chunks
     WHEN NEW.text LIKE '%${FAIL_MARKER}%'
     BEGIN SELECT RAISE(ABORT, 'synthetic chunk insert failure'); END`,
  );
}
function removeChunkFailure(): void {
  getDb().exec("DROP TRIGGER IF EXISTS fail_chunk_insert");
}

function docRows(): Array<{ id: string; content_hash: string; chunk_count: number }> {
  return getDb().prepare("SELECT id, content_hash, chunk_count FROM documents WHERE source_id=?")
    .all(sourceId) as Array<{ id: string; content_hash: string; chunk_count: number }>;
}
function chunkTexts(documentId: string): string[] {
  return (getDb().prepare("SELECT text FROM document_chunks WHERE document_id=? ORDER BY chunk_index")
    .all(documentId) as Array<{ text: string }>).map((r) => r.text);
}

beforeEach(() => {
  removeChunkFailure();
  getDb().prepare("DELETE FROM document_chunks").run();
  getDb().prepare("DELETE FROM documents").run();
  getDb().prepare("DELETE FROM document_sources").run();
  rmSync(sourceRoot, { recursive: true, force: true });
  mkdirSync(sourceRoot, { recursive: true });
  sourceRow = createDocumentSource({ path: sourceRoot, label: null });
  sourceId = sourceRow.id;
});

afterAll(() => {
  try { rmSync(tmpRoot, { recursive: true, force: true }); } catch {}
  try { rmSync(sourceRoot, { recursive: true, force: true }); } catch {}
});

describe("upsertLocalDocument is an atomic replace", () => {
  const entry = (text: string) => ({ abs: join(sourceRoot, "doc.md"), rel: "doc.md", mtime_ms: 2_000, size: text.length });

  it("lands the new hash and the new chunks together", async () => {
    await upsertLocalDocument(sourceId, { ...entry(oldText), mtime_ms: 1_000 }, oldText, hashContent(oldText), undefined);
    const [before] = docRows();
    expect(chunkTexts(before.id)).toHaveLength(2);

    await upsertLocalDocument(sourceId, entry(newGoodText), newGoodText, hashContent(newGoodText), before.id);

    const [after] = docRows();
    expect(after.id).toBe(before.id);
    expect(after.content_hash).toBe(hashContent(newGoodText));
    expect(after.chunk_count).toBe(2);
    expect(chunkTexts(after.id).join("")).toContain("nnnn");
    expect(chunkTexts(after.id).join("")).not.toContain("oooo");
  });

  it("keeps the old row, hash and chunks when the chunk insert fails midway", async () => {
    await upsertLocalDocument(sourceId, { ...entry(oldText), mtime_ms: 1_000 }, oldText, hashContent(oldText), undefined);
    const [before] = docRows();
    const oldChunks = chunkTexts(before.id);
    expect(oldChunks).toHaveLength(2);

    installChunkFailure();
    await expect(
      upsertLocalDocument(sourceId, entry(newBadText), newBadText, hashContent(newBadText), before.id),
    ).rejects.toThrow(/synthetic chunk insert failure/);

    expect(docRows()).toEqual([before]);
    expect(chunkTexts(before.id)).toEqual(oldChunks);
  });

  it("leaves no half-written document when a brand new file fails to insert", async () => {
    installChunkFailure();
    await expect(
      upsertLocalDocument(sourceId, entry(newBadText), newBadText, hashContent(newBadText), undefined),
    ).rejects.toThrow(/synthetic chunk insert failure/);

    expect(docRows()).toEqual([]);
    expect(getDb().prepare("SELECT COUNT(*) AS n FROM document_chunks").get()).toEqual({ n: 0 });
  });

  it("retries on the next scan after a failed replacement", async () => {
    const abs = join(sourceRoot, "doc.md");
    writeFileSync(abs, oldText);
    await indexSource(sourceRow);
    const [before] = docRows();

    // Content changes; the replacement fails; the stored hash must still be the old one.
    writeFileSync(abs, newBadText);
    installChunkFailure();
    const failed = await indexSource(sourceRow);
    expect(failed.errors).toBe(1);
    expect(docRows()).toEqual([before]);

    // Failure clears; the same file is picked up again instead of skipped as unchanged.
    removeChunkFailure();
    const retried = await indexSource(sourceRow);
    expect(retried.updated).toBe(1);
    const [after] = docRows();
    expect(after.content_hash).toBe(hashContent(newBadText));
    expect(chunkTexts(after.id).join("")).toContain(FAIL_MARKER);
  });
});

describe("upsertRemoteDocument is an atomic replace", () => {
  const remoteInput = (text: string, updated: string) => ({
    path: "jira://ABC-9",
    title: "ABC-9: replication lag",
    externalUpdatedAt: updated,
    text,
  });
  let remoteSourceId: string;
  beforeEach(() => {
    const s = createDocumentSource({
      path: "jira-project://ABC", label: "ABC",
      kind: "jira_project", config: { project_key: "ABC" },
    });
    remoteSourceId = s.id;
  });
  const remoteRows = () => getDb()
    .prepare("SELECT id, content_hash, chunk_count, mtime_ms FROM documents WHERE source_id=?")
    .all(remoteSourceId) as Array<{ id: string; content_hash: string; chunk_count: number; mtime_ms: number }>;

  it("keeps the old row, hash and chunks when the chunk insert fails midway", async () => {
    await upsertRemoteDocument(remoteSourceId, remoteInput(oldText, "2026-01-01T00:00:00Z"));
    const [before] = remoteRows();
    const oldChunks = chunkTexts(before.id);
    expect(oldChunks).toHaveLength(2);

    installChunkFailure();
    await expect(
      upsertRemoteDocument(remoteSourceId, remoteInput(newBadText, "2026-01-02T00:00:00Z")),
    ).rejects.toThrow(/synthetic chunk insert failure/);

    expect(remoteRows()).toEqual([before]);
    expect(chunkTexts(before.id)).toEqual(oldChunks);

    // The next sync retries instead of treating the item as unchanged.
    removeChunkFailure();
    const retry = await upsertRemoteDocument(remoteSourceId, remoteInput(newBadText, "2026-01-02T00:00:00Z"));
    expect(retry.status).toBe("updated");
  });

  it("leaves no half-written document when a brand new item fails to insert", async () => {
    installChunkFailure();
    await expect(
      upsertRemoteDocument(remoteSourceId, remoteInput(newBadText, "2026-01-02T00:00:00Z")),
    ).rejects.toThrow(/synthetic chunk insert failure/);
    expect(remoteRows()).toEqual([]);
  });
});
