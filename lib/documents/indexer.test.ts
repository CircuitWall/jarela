import { describe, it, expect, beforeEach, afterAll, vi } from "vitest";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, utimesSync, statSync, unlinkSync, promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Isolated SQLite per test run; tmp source root for the file fixtures.
const tmpRoot = mkdtempSync(join(tmpdir(), "jarela-test-indexer-"));
process.env.JARELA_DB_DIR = tmpRoot;
const sourceRoot = mkdtempSync(join(tmpdir(), "jarela-indexer-fixtures-"));

// embedBestEffort is controlled per-test via `embedImpl` so each test can
// script a different provider response (success / transient / terminal)
// without re-mocking the module.
type EmbedResult = {
  vectors: (number[] | null)[];
  error: string | null;
  failed: number;
  terminal: boolean[];
};
let embedImpl: (texts: string[]) => EmbedResult;
const embedBestEffortSpy = vi.fn(async (texts: string[]) => ({
  ...embedImpl(texts), modelSignature: "synthetic-model",
}));

vi.mock("@/lib/embeddings", () => ({
  embed: vi.fn().mockResolvedValue(null),
  embedBestEffort: (texts: string[]) => embedBestEffortSpy(texts),
  processMessageEmbeddingJobs: vi.fn(async () => 0),
  upsertMemoryEmbedCache: () => {},
  evictMemoryEmbedCache: () => {},
  upsertMessageEmbedCache: () => {},
  resetMessageEmbedCache: () => {},
}));

const {
  backfillSourceEmbeddings,
  clearSourceEmbeddings,
  hashContent,
  indexSource,
  isSkippedFileName,
  upsertLocalDocument,
} = await import("./indexer");
const { decodeEmbedding } = await import("./embedding-codec");
const { resetConfigCache } = await import("@/lib/env/config");
const { getDb } = await import("@/lib/db");
const { createDocumentSource } = await import("@/lib/stores/document-sources");

let sourceId: string;
let sourceRow: Awaited<ReturnType<typeof createDocumentSource>>;

beforeEach(() => {
  getDb().prepare("DELETE FROM document_chunks").run();
  getDb().prepare("DELETE FROM documents").run();
  getDb().prepare("DELETE FROM document_sources").run();
  // Each test walks the whole source directory, so leftover files from a
  // prior test (e.g. "bad-content.txt") would get picked up as new files
  // and skew the embedBestEffort call count — start with an empty dir.
  rmSync(sourceRoot, { recursive: true, force: true });
  mkdirSync(sourceRoot, { recursive: true });
  sourceRow = createDocumentSource({ path: sourceRoot, label: null });
  sourceId = sourceRow.id;
  embedBestEffortSpy.mockClear();
  embedImpl = (texts) => ({
    vectors: texts.map(() => [0.1]),
    error: null,
    failed: 0,
    terminal: texts.map(() => false),
  });
});

afterAll(() => {
  try { rmSync(tmpRoot, { recursive: true, force: true }); } catch {}
  try { rmSync(sourceRoot, { recursive: true, force: true }); } catch {}
});

function chunkRows(): Array<{ embedding: string | Uint8Array | null; embed_failed_at: string | null }> {
  return getDb()
    .prepare(
      `SELECT c.embedding, c.embed_failed_at
       FROM document_chunks c JOIN documents d ON d.id = c.document_id
       WHERE d.source_id = ?`,
    )
    .all(sourceId) as unknown as Array<{ embedding: string | null; embed_failed_at: string | null }>;
}

describe("indexSource — terminal vs transient embedding failures (issue #597)", () => {
  it("applies configured per-file and per-source limits during walking", async () => {
    const previousFileLimit = process.env.JARELA_DOC_MAX_FILE_BYTES;
    const previousSourceLimit = process.env.JARELA_DOC_MAX_FILES_PER_SOURCE;
    process.env.JARELA_DOC_MAX_FILE_BYTES = "1024";
    process.env.JARELA_DOC_MAX_FILES_PER_SOURCE = "2";
    resetConfigCache();
    try {
      writeFileSync(join(sourceRoot, "a.txt"), "a".repeat(512));
      writeFileSync(join(sourceRoot, "b.txt"), "b".repeat(512));
      writeFileSync(join(sourceRoot, "c.txt"), "c".repeat(512));

      const stats = await indexSource(sourceRow, { maxFiles: Number.MAX_SAFE_INTEGER });

      expect(stats.scanned).toBe(2);
      expect(getDb().prepare("SELECT COUNT(*) AS count FROM documents WHERE source_id=?").get(sourceId))
        .toEqual({ count: 2 });

      process.env.JARELA_DOC_MAX_FILES_PER_SOURCE = "10";
      resetConfigCache();
      writeFileSync(join(sourceRoot, "large.txt"), "x".repeat(1025));
      const withFileSizeLimit = await indexSource(sourceRow, { maxFiles: Number.MAX_SAFE_INTEGER });

      expect(withFileSizeLimit.scanned).toBe(3);
      expect(getDb().prepare("SELECT COUNT(*) AS count FROM documents WHERE source_id=?").get(sourceId))
        .toEqual({ count: 3 });

      process.env.JARELA_DOC_MAX_FILES_PER_SOURCE = "2";
      resetConfigCache();
      const truncated = await indexSource(sourceRow, { maxFiles: Number.MAX_SAFE_INTEGER });

      expect(truncated.scanned).toBe(2);
      expect(truncated.removed).toBe(0);
      expect(getDb().prepare("SELECT COUNT(*) AS count FROM documents WHERE source_id=?").get(sourceId))
        .toEqual({ count: 3 });
    } finally {
      if (previousFileLimit === undefined) delete process.env.JARELA_DOC_MAX_FILE_BYTES;
      else process.env.JARELA_DOC_MAX_FILE_BYTES = previousFileLimit;
      if (previousSourceLimit === undefined) delete process.env.JARELA_DOC_MAX_FILES_PER_SOURCE;
      else process.env.JARELA_DOC_MAX_FILES_PER_SOURCE = previousSourceLimit;
      resetConfigCache();
    }
  });

  it("persists model provenance on ingestion and backfill, and clears it on reindex", async () => {
    writeFileSync(join(sourceRoot, "provenance.txt"), "synthetic document content");
    await indexSource(sourceRow);
    const signatures = () => getDb().prepare(
      "SELECT embedding_model_signature FROM document_chunks",
    ).all() as Array<{ embedding_model_signature: string | null }>;
    expect(signatures()).toEqual([{ embedding_model_signature: "synthetic-model" }]);
    clearSourceEmbeddings(sourceId);
    expect(signatures()).toEqual([{ embedding_model_signature: null }]);
    await backfillSourceEmbeddings(sourceId);
    expect(signatures()).toEqual([{ embedding_model_signature: "synthetic-model" }]);
  });

  it("stops retrying a chunk whose embedding failed terminally", async () => {
    const abs = join(sourceRoot, "bad-content.txt");
    writeFileSync(abs, "some content the provider will permanently reject");

    embedImpl = (texts) => ({
      vectors: texts.map(() => null),
      error: "HTTP 400 content rejected",
      failed: texts.length,
      terminal: texts.map(() => true),
    });

    await indexSource(sourceRow);
    expect(embedBestEffortSpy).toHaveBeenCalledTimes(1);
    let rows = chunkRows();
    expect(rows).toHaveLength(1);
    expect(rows[0].embedding).toBeNull();
    expect(rows[0].embed_failed_at).not.toBeNull();

    // Second tick over the same unchanged file must not resubmit the
    // permanently-failed chunk — this is the "forever" bug from #597.
    embedBestEffortSpy.mockClear();
    await indexSource(sourceRow);
    expect(embedBestEffortSpy).not.toHaveBeenCalled();

    rows = chunkRows();
    expect(rows[0].embedding).toBeNull();
    expect(rows[0].embed_failed_at).not.toBeNull();
  });

  it("keeps retrying a chunk whose embedding failed transiently", async () => {
    const abs = join(sourceRoot, "rate-limited.txt");
    writeFileSync(abs, "content that hits a transient rate limit");

    embedImpl = (texts) => ({
      vectors: texts.map(() => null),
      error: "HTTP 429 rate limited",
      failed: texts.length,
      terminal: texts.map(() => false),
    });

    await indexSource(sourceRow);
    expect(embedBestEffortSpy).toHaveBeenCalledTimes(1);
    let rows = chunkRows();
    expect(rows[0].embedding).toBeNull();
    expect(rows[0].embed_failed_at).toBeNull();

    // Next tick over the same unchanged file must retry — nothing marked
    // it permanently failed.
    embedBestEffortSpy.mockClear();
    embedImpl = (texts) => ({
      vectors: texts.map(() => [0.2]),
      error: null,
      failed: 0,
      terminal: texts.map(() => false),
    });
    await indexSource(sourceRow);
    expect(embedBestEffortSpy).toHaveBeenCalledTimes(1);

    rows = chunkRows();
    expect(rows[0].embedding).not.toBeNull();
    expect(rows[0].embed_failed_at).toBeNull();
  });

  it("force-reembeds unchanged files during a manual source rescan", async () => {
    const abs = join(sourceRoot, "stable.txt");
    writeFileSync(abs, "stable content whose embedding model will change");

    await indexSource(sourceRow);
    expect(decodeEmbedding(chunkRows()[0].embedding)).toEqual([Math.fround(0.1)]);

    embedBestEffortSpy.mockClear();
    embedImpl = (texts) => ({
      vectors: texts.map(() => [0.9]),
      error: null,
      failed: 0,
      terminal: texts.map(() => false),
    });
    const stats = await indexSource(sourceRow, { maxFiles: Number.MAX_SAFE_INTEGER, forceReembed: true });

    expect(embedBestEffortSpy).toHaveBeenCalledTimes(1);
    expect(decodeEmbedding(chunkRows()[0].embedding)).toEqual([Math.fround(0.9)]);
    expect(stats.updated).toBe(1);
  });

  it("clears and backfills existing source vectors when an embedding model changes", async () => {
    const abs = join(sourceRoot, "remote-like.txt");
    writeFileSync(abs, "document content with an existing vector");
    await indexSource(sourceRow);
    expect(decodeEmbedding(chunkRows()[0].embedding)).toEqual([Math.fround(0.1)]);

    expect(clearSourceEmbeddings(sourceId)).toBe(1);
    expect(chunkRows()[0].embedding).toBeNull();
    embedImpl = (texts) => ({
      vectors: texts.map(() => [0.75]),
      error: null,
      failed: 0,
      terminal: texts.map(() => false),
    });

    const result = await backfillSourceEmbeddings(sourceId);
    expect(result).toEqual({ chunks: 1, embedded: 1, failed: 0, error: null });
    expect(decodeEmbedding(chunkRows()[0].embedding)).toEqual([0.75]);
  });

  it.each([false, true])("preserves chunks and backfills unchanged content (touched=%s)", async (touched) => {
    const abs = join(sourceRoot, "unchanged.txt");
    writeFileSync(abs, "stable synthetic document");
    await indexSource(sourceRow);
    const chunkIds = () => getDb().prepare("SELECT id FROM document_chunks ORDER BY id").all();
    const before = chunkIds();
    clearSourceEmbeddings(sourceId);
    embedBestEffortSpy.mockClear();
    if (touched) {
      const future = new Date(Date.now() + 10_000);
      utimesSync(abs, future, future);
    }

    const stats = await indexSource(sourceRow);

    expect(stats).toEqual({ scanned: 1, added: 0, updated: 0, removed: 0, unchanged: 1, errors: 0 });
    expect(chunkIds()).toEqual(before);
    expect(embedBestEffortSpy).toHaveBeenCalledOnce();
    expect(getDb().prepare("SELECT mtime_ms, size_bytes FROM documents WHERE source_id=?").get(sourceId))
      .toEqual({ mtime_ms: Math.floor(statSync(abs).mtimeMs), size_bytes: statSync(abs).size });
  });

  it.each([false, true])("replaces chunks once during forced reindex (touched=%s)", async (touched) => {
    const abs = join(sourceRoot, "forced.txt");
    writeFileSync(abs, "stable forced content");
    await indexSource(sourceRow);
    const before = getDb().prepare("SELECT id FROM document_chunks").get();
    embedBestEffortSpy.mockClear();
    if (touched) {
      const future = new Date(Date.now() + 10_000);
      utimesSync(abs, future, future);
    }

    const stats = await indexSource(sourceRow, { forceReembed: true });

    expect(stats).toEqual({ scanned: 1, added: 0, updated: 1, removed: 0, unchanged: 0, errors: 0 });
    expect(getDb().prepare("SELECT id FROM document_chunks").get()).not.toEqual(before);
    expect(embedBestEffortSpy).toHaveBeenCalledOnce();
  });

  it.each([false, true])("reports unchanged backfill failures consistently (touched=%s)", async (touched) => {
    const abs = join(sourceRoot, "backfill-failure.txt");
    writeFileSync(abs, "synthetic backfill failure");
    await indexSource(sourceRow);
    clearSourceEmbeddings(sourceId);
    if (touched) {
      const future = new Date(Date.now() + 10_000);
      utimesSync(abs, future, future);
    }
    embedImpl = (texts) => ({
      vectors: texts.map(() => null), failed: texts.length, terminal: texts.map(() => false),
      error: "Synthetic provider unavailable",
    });

    const stats = await indexSource(sourceRow);

    expect(stats).toMatchObject({
      unchanged: 1, updated: 0, errors: 0, embed_failed: 1, embed_error: "Synthetic provider unavailable",
    });
    expect(getDb().prepare("SELECT last_error FROM document_sources WHERE id=?").get(sourceId))
      .toEqual({ last_error: "1 chunk failed to embed: Synthetic provider unavailable" });
  });

  it("counts changed and deleted documents without recreating document identities", async () => {
    const abs = join(sourceRoot, "changed.txt");
    writeFileSync(abs, "original content");
    await indexSource(sourceRow);
    const before = getDb().prepare("SELECT id FROM documents WHERE source_id=?").get(sourceId);
    writeFileSync(abs, "updated content with a different size");
    expect(await indexSource(sourceRow)).toEqual({
      scanned: 1, added: 0, updated: 1, removed: 0, unchanged: 0, errors: 0,
    });
    expect(getDb().prepare("SELECT id FROM documents WHERE source_id=?").get(sourceId)).toEqual(before);
    unlinkSync(abs);
    expect(await indexSource(sourceRow)).toEqual({
      scanned: 0, added: 0, updated: 0, removed: 1, unchanged: 0, errors: 0,
    });
    expect(chunkRows()).toEqual([]);
  });

  it.each([false, true])("only spends the per-tick budget on backfill work when required (missing=%s)", async (missing) => {
    writeFileSync(join(sourceRoot, "a.txt"), "already indexed");
    await indexSource(sourceRow);
    if (missing) clearSourceEmbeddings(sourceId);
    writeFileSync(join(sourceRoot, "b.txt"), "new file waiting");
    embedBestEffortSpy.mockClear();

    const stats = await indexSource(sourceRow, { maxFiles: 1 });

    expect(stats.unchanged).toBe(1);
    expect(stats.added).toBe(missing ? 0 : 1);
    expect(embedBestEffortSpy).toHaveBeenCalledOnce();
    expect(getDb().prepare("SELECT COUNT(*) AS count FROM documents WHERE source_id=?").get(sourceId))
      .toEqual({ count: missing ? 1 : 2 });
  });

  it("skips binary files without spending the indexing budget", async () => {
    writeFileSync(join(sourceRoot, "a.txt"), Buffer.from([0, 1, 2]));
    writeFileSync(join(sourceRoot, "b.txt"), "valid synthetic text");

    const stats = await indexSource(sourceRow, { maxFiles: 1 });

    expect(stats).toEqual({ scanned: 2, added: 1, updated: 0, removed: 0, unchanged: 0, errors: 0 });
    expect(embedBestEffortSpy).toHaveBeenCalledOnce();
  });

  it("does not read unchanged files unless forced reindexing requests the content", async () => {
    const abs = join(sourceRoot, "fast-path.txt");
    writeFileSync(abs, "synthetic fast-path document");
    await indexSource(sourceRow);
    const read = vi.spyOn(fs, "readFile");
    try {
      await indexSource(sourceRow);
      expect(read).not.toHaveBeenCalled();
      await indexSource(sourceRow, { forceReembed: true });
      expect(read).toHaveBeenCalledOnce();
      expect(read).toHaveBeenCalledWith(abs);
    } finally {
      read.mockRestore();
    }
  });

  it.each(["stable", "touched", "forced", "changed"] as const)(
    "records a %s embedding exception and continues processing other files",
    async (scenario) => {
      const abs = join(sourceRoot, "a.txt");
      writeFileSync(abs, "original synthetic content");
      await indexSource(sourceRow);
      clearSourceEmbeddings(sourceId);
      if (scenario === "touched") {
        const future = new Date(Date.now() + 10_000);
        utimesSync(abs, future, future);
      }
      if (scenario === "changed") writeFileSync(abs, "changed synthetic content with a new size");
      writeFileSync(join(sourceRoot, "b.txt"), "healthy document");
      let first = true;
      embedImpl = (texts) => {
        if (first) {
          first = false;
          throw new Error("Synthetic embedding exception");
        }
        return { vectors: texts.map(() => [0.5]), error: null, failed: 0, terminal: texts.map(() => false) };
      };

      const stats = await indexSource(sourceRow, { forceReembed: scenario === "forced" });

      expect(stats).toEqual({
        scanned: 2, added: 1, updated: 0, removed: 0,
        unchanged: scenario === "stable" || scenario === "touched" ? 1 : 0, errors: 1,
      });
      expect(getDb().prepare("SELECT last_error FROM document_sources WHERE id=?").get(sourceId))
        .toEqual({ last_error: "Synthetic embedding exception" });
      expect(getDb().prepare("SELECT COUNT(*) AS count FROM documents WHERE source_id=?").get(sourceId))
        .toEqual({ count: 2 });
    },
  );
});

describe("indexer ingestion denylist", () => {
  it("skips vendored dependency trees and generated bundle files", async () => {
    mkdirSync(join(sourceRoot, "vendor", "pkg"), { recursive: true });
    mkdirSync(join(sourceRoot, "site-packages", "pkg"), { recursive: true });
    mkdirSync(join(sourceRoot, "python_embeded"), { recursive: true });
    mkdirSync(join(sourceRoot, "app"), { recursive: true });
    writeFileSync(join(sourceRoot, "vendor", "pkg", "lib.py"), "vendored python");
    writeFileSync(join(sourceRoot, "site-packages", "pkg", "mod.py"), "installed python");
    writeFileSync(join(sourceRoot, "python_embeded", "runtime.py"), "portable runtime");
    writeFileSync(join(sourceRoot, "app", "notes.md"), "# notes");
    writeFileSync(join(sourceRoot, "app", "config.json"), '{"ok":true}');
    writeFileSync(join(sourceRoot, "app", "main.js"), "console.log('kept')");
    writeFileSync(join(sourceRoot, "app", "bundle.min.js"), "console.log('minified')");
    writeFileSync(join(sourceRoot, "app", "styles.min.css"), "body{color:red}");
    writeFileSync(join(sourceRoot, "app", "package-lock.json"), '{"lockfileVersion":3}');
    writeFileSync(join(sourceRoot, "app", "tokenizer.json"), '{"vocab":{}}');
    writeFileSync(join(sourceRoot, "app", "source.js.map"), '{"version":3}');

    const stats = await indexSource(sourceRow, { maxFiles: Number.MAX_SAFE_INTEGER });

    expect(stats.scanned).toBe(3);
    expect(getDb().prepare("SELECT rel_path FROM documents WHERE source_id=? ORDER BY rel_path").all(sourceId))
      .toEqual([
        { rel_path: "app/config.json" },
        { rel_path: "app/main.js" },
        { rel_path: "app/notes.md" },
      ]);
  });

  it("removes a previously indexed file that the walk denylist excludes", async () => {
    // A watcher path may have indexed package-lock.json before the
    // sweep exclusions were enforced in reindexLocalFile; the next full
    // sweep must evict it because it is no longer in the walk set.
    const abs = join(sourceRoot, "package-lock.json");
    const text = '{"lockfileVersion":3,"packages":{}}';
    writeFileSync(abs, text);
    const st = statSync(abs);
    await upsertLocalDocument(
      sourceId,
      { abs, rel: "package-lock.json", mtime_ms: Math.floor(st.mtimeMs), size: st.size },
      text,
      hashContent(text),
      undefined,
    );
    expect(getDb().prepare("SELECT COUNT(*) AS count FROM documents WHERE source_id=?").get(sourceId))
      .toEqual({ count: 1 });

    const stats = await indexSource(sourceRow, { maxFiles: Number.MAX_SAFE_INTEGER });

    expect(stats.removed).toBe(1);
    expect(getDb().prepare("SELECT COUNT(*) AS count FROM documents WHERE source_id=?").get(sourceId))
      .toEqual({ count: 0 });
    expect(chunkRows()).toEqual([]);
  });

  it.each([
    ["bundle.min.js", true],
    ["styles.min.css", true],
    ["package-lock.json", true],
    ["pnpm-lock.yaml", true],
    ["tokenizer.json", true],
    ["vocab.json", true],
    ["merges.txt", true],
    ["source.js.map", true],
    ["api.pb.go", true],
    ["app.js", false],
    ["notes.md", false],
    ["config.json", false],
  ])("classifies %s as skipped=%s", (name, expected) => {
    expect(isSkippedFileName(name)).toBe(expected);
  });
});
