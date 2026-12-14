---
description: "Use when: implementing, fixing, or testing document sources, indexing, chunking, embedding backfill, search, or retention in lib/documents/"
tools: [read, edit, search, execute]
reasoning-effort: high
---

# Document RAG Agent

Scope: `lib/documents/` — the document corpus: source registration and walking,
remote indexers, change detection, chunking, embedding backfill, corpus search,
and the index lifecycle. The data lives in `document_sources`, `documents`, and
`document_chunks`; source rows are owned by
[document-sources.ts](../stores/document-sources.ts).

Follow [AGENTS.md](../../AGENTS.md), [the stores guide](../stores/Agent.md), and
[the embeddings guide](../embeddings/Agent.md). Background decisions:
[ADR-0024](../../docs/adr/0024-document-rag.md),
[ADR-0026](../../docs/adr/0026-remote-document-sources.md),
[ADR-0110](../../docs/adr/0110-consistent-mail-indexing.md), and
[ADR-0133](../../docs/adr/0133-document-index-lifecycle.md), and
[ADR-0143](../../docs/adr/0143-database-compaction-out-of-process.md).

## Contracts and patterns

### 1. One filter set for the sweep and the watcher

The full walk in [indexer.ts](./indexer.ts) skips dot-directories, `SKIP_DIRS`,
disallowed extensions, generated file names (`isSkippedFileName`: lockfiles,
`*.min.js`, `*.map`, tokenizer assets), oversized files, and the configured file
count cap. A filesystem watcher or a task invokes the single-file path
[reindexLocalFile](./reindex-local-file.ts) without walking, so that path must
re-apply the same filters. It imports `ALLOWED_EXT`, `SKIP_DIRS`, and
`isSkippedFileName` from the indexer rather than copying them. When a file is
excluded but a row already exists, the single-file path deletes the row so its
chunks cannot keep influencing search. The full sweep reaches the same state
because excluded files are absent from the walk set and therefore from `onDisk`.
A watcher event for `package-lock.json` once embedded 190 chunks because only the
extension allowlist was re-checked; do not reintroduce a second filter list.

### 2. Change detection and bounded sweeps

`indexSource` compares `mtime_ms` and `size_bytes`, then falls back to a SHA-256
content hash when metadata moved. Unchanged content only touches the row and
still backfills any missing embeddings; changed content replaces the document's
chunks. A sweep processes at most `MAX_INDEX_PER_TICK_PER_SOURCE` (50) files per
source per tick so a newly added source cannot block the scheduler for minutes.
Deleted files are removed only when the walk was **not** truncated by
`docMaxFilesPerSource`; a truncated walk must never delete rows it did not see.

### 3. Replace atomically, then embed best-effort

Replacing a document's content is one `withDbTransaction`: the row update
(hash, mtime, size), the old-chunk delete, and the new-chunk insert commit
together, so a failure keeps the previous row, hash, and chunks and the next
scan retries. [upsertLocalDocument](./indexer.ts) and
[upsertRemoteDocument](./remote/upsert.ts) chunk first (`chunkText`, CPU only),
open the transaction around the row write plus `replaceDocumentChunks`
(synchronous, no IO), and call `embedInsertedChunks` after it commits. Never
write the hash before the chunks are in, and never put embedding or file reads
inside the transaction. Chunks are inserted with a NULL embedding; vectors and
the producing `embedding_model_signature` are persisted together afterwards;
terminal per-input failures are recorded with `embed_failed_at` and
`embed_error` so later sweeps stop resubmitting them. Unembedded chunks remain
searchable by substring until a later backfill or an explicit reindex.
`backfillDocumentEmbeddings` reads unembedded chunks through the read pool,
excluding recent terminal failures ([ADR-0153](../../docs/adr/0153-embedding-failures-terminal-only-for-content.md)).
Both it and the new-document path embed in slices of `EMBED_SLICE` (100) chunks
and save each slice in its own transaction before starting the next, so a
restart keeps the progress of a document that takes minutes; embedding stops at
the first slice that made no progress (embedded none and marked none terminal: an
outage or retryable failure) instead of working through the rest, while a slice of
only content failures still counts as progress. A terminally failed chunk is retried once when its failure is older than
seven days (`UNRECOGNIZED_FAILURE_RETRY_AFTER_MS`), unless its stored error is
one of the content messages in `CONTENT_FAILURE_MESSAGES`: those are the chunk's
own fault and are never retried. A retried chunk that embeds has `embed_failed_at`
and `embed_error` cleared; one that fails again waits another seven days. The source row gets a composite error when any
chunk failed, so the Documents panel can surface degraded semantic search.
Remote items whose content is unchanged are not re-visited for missing vectors
by the scheduled sync; only the manual reindex route backfills them.

### 4. Search, scoring, and the exclusion policy

[searchDocuments](./search.ts) scans bounded candidate pages (2,000 rows per
page, 20,000 rows total by default) from the read pool, scores cosine similarity,
and falls back to a substring/token score when a chunk has no usable vector.
When the document recall policy defines topics or excluded documents
([recall-policy.ts](./recall-policy.ts)), every candidate chunk must carry the
same model signature and dimension as the topic vectors; otherwise search throws
`DocumentExclusionUnavailableError` rather than returning content the exclusion
policy could not check. A dimension mismatch clears that document's embeddings
and the next sweep re-embeds it. Exclusion is fail-closed, never best-effort.

### 5. Remote sources use cursors, not mtimes

Remote kinds (`github_repo`, `github_pulls`, `gmail_mail`, `outlook_mail`,
`icloud_mail`, `jira_project`, `jira_jql`, `confluence_space`, `confluence_cql`,
and `on_demand_url`) are dispatched by [remote/index.ts](./remote/index.ts). They
store an incremental cursor in `document_sources.last_cursor`; there is no
background walk. A remote reindex refreshes the source and backfills unchanged
chunks after clearing their vectors. Mail sources share normalization and
indexing rules ([mail-source-config.ts](./mail-source-config.ts)); keep them
consistent across Gmail, Outlook, and iCloud.

### 6. Keep corpus reads off the event loop

Reads that grow with the corpus go through `readAppRows` from
[read-pool.ts](../db/read-pool.ts) ([ADR-0118](../../docs/adr/0118-async-sqlite-driver.md)):
the indexed-document diff, unembedded chunks, search candidate pages, and source
statistics. Writes and small row lookups stay on the synchronous writer. Never
scan `documents` or `document_chunks` on the writer inside a request path.

### 7. Lifecycle and retention

[lifecycle.ts](./lifecycle.ts) runs the scheduler's document-index lifecycle
sweep: disabled sources are purged after their retention window, and freed pages
are reclaimed incrementally ([ADR-0133](../../docs/adr/0133-document-index-lifecycle.md)).
The one-time full compaction is different: it runs in a `node:sqlite` child
process and is verified with `PRAGMA quick_check`, never on the second-build
maintenance pool ([vacuum-child.ts](./vacuum-child.ts),
[ADR-0143](../../docs/adr/0143-database-compaction-out-of-process.md)). A
disabled source keeps its indexed content until that sweep; queued watcher
events must not reindex or delete it. [source-stats-cache.ts](./source-stats-cache.ts)
bounds the source counts shown in the UI and is invalidated by corpus writes.

## Anti-patterns

- **Duplicating the index filters in a second code path.** The watcher once
  bypassed the lockfile denylist. Import the indexer's predicates; never write a
  parallel `SKIP_DIRS`/extension list.
- **Indexing generated, bundled, or lock files.** They are large, low-signal, and
  expensive to embed; add the pattern to `isSkippedFileName` instead.
- **Deleting during a truncated walk.** The walk did not see the whole source;
  absence from the list is not evidence of deletion.
- **Writing the new hash before the new chunks.** A crash between the two left a
  document the next scan skipped as unchanged, with no chunks.
- **Re-embedding unchanged content.** Compare mtime/size and the content hash
  first; touching a OneDrive file must not re-embed it.
- **Reading corpus tables on the writer in a request path.** A 43k-document
  source measured over a second; use the read pool.
- **Applying topic exclusion without a signature check.** If a vector cannot be
  proven to come from the topic model, fail closed.
- **Unbounded per-tick indexing.** A new source with thousands of files must not
  hold the scheduler; respect the 50-file cap.
- **Reindexing a disabled source from a queued event.** Check `enabled` before
  reading, writing, or deleting.

## File map

| Concern | Files |
| --- | --- |
| Walk, change detection, chunk+embed, sweep | [indexer.ts](./indexer.ts), [indexer.test.ts](./indexer.test.ts), [atomic-replace.test.ts](./atomic-replace.test.ts) |
| Single-file watcher path | [reindex-local-file.ts](./reindex-local-file.ts), [reindex-local-file.test.ts](./reindex-local-file.test.ts) |
| Chunking and vector codec | [chunker.ts](./chunker.ts), [embedding-codec.ts](./embedding-codec.ts), [embedding-codec.test.ts](./embedding-codec.test.ts) |
| Search and exclusion policy | [search.ts](./search.ts), [search.test.ts](./search.test.ts), [recall-policy.ts](./recall-policy.ts) |
| Retention and stats | [lifecycle.ts](./lifecycle.ts), [lifecycle.test.ts](./lifecycle.test.ts), [vacuum-child.ts](./vacuum-child.ts), [vacuum-child.test.ts](./vacuum-child.test.ts), [source-stats-cache.ts](./source-stats-cache.ts), [source-stats-cache.test.ts](./source-stats-cache.test.ts) |
| Remote indexers | [remote/index.ts](./remote/index.ts), [remote/github.ts](./remote/github.ts), [remote/mail.ts](./remote/mail.ts), [remote/icloud.ts](./remote/icloud.ts), [remote/jira.ts](./remote/jira.ts), [remote/confluence.ts](./remote/confluence.ts), [remote/upsert.ts](./remote/upsert.ts), [remote/flatten.ts](./remote/flatten.ts) |
| Mail normalization | [mail-source-config.ts](./mail-source-config.ts) |

## Testing requirements

- Run `npx vitest run lib/documents --pool=vmForks`.
- Cover the walk denylist and the single-file parity path, including eviction of
  a previously indexed `package-lock.json` or `node_modules` file
  ([reindex-local-file.test.ts](./reindex-local-file.test.ts)).
- Cover truncated sweeps (no deletion), unchanged content (no re-embed), changed
  content (chunk replacement), and the 50-file per-tick cap
  ([indexer.test.ts](./indexer.test.ts)).
- Cover atomic replacement: inject a chunk-insert failure with a SQLite trigger and
  assert the old row, hash, and chunks survive and the next scan retries, for local
  and remote documents ([atomic-replace.test.ts](./atomic-replace.test.ts)).
- Cover terminal versus retryable embed failures, backfill of unembedded chunks,
  and the source-level composite error.
- Cover the 100-chunk slices (saved before the next starts, stop after a slice
  that makes no progress, continue past an all-terminal slice) and the seven-day retry window (old non-content failure
  retried and cleared; recent and content failures left alone).
- Cover topic exclusion with a matching signature, a mismatched dimension, and a
  missing signature; assert `DocumentExclusionUnavailableError` rather than a hit
  ([search.test.ts](./search.test.ts)).
- Cover remote cursor advancement, unchanged-item handling, and mail
  normalization ([remote/index.test.ts](./remote/index.test.ts),
  [remote/mail.test.ts](./remote/mail.test.ts)).
- Cover retention of disabled sources and the lifecycle sweep
  ([lifecycle.test.ts](./lifecycle.test.ts)); close the read pool in teardown.
- Run `npx tsc --noEmit` and `npm run lint` before treating a change as complete.

## Review checks

- [ ] Root workflow followed: tier classified from every module touched, chief-of-staff workflow used when two or more modules change, and each `npm run check:impact` follow-up done or recorded (see Module review and feature contracts in AGENTS.md).
- [ ] The sweep and the single-file watcher use the same imported filters;
      excluded files evict existing rows.
- [ ] Truncated sweeps never delete; deleted files are removed only after a
      complete walk.
- [ ] Unchanged content is touched, not re-chunked or re-embedded.
- [ ] Row update, chunk delete, and chunk insert share one `withDbTransaction`;
      chunking runs before it and embedding after it.
- [ ] Chunk vectors store their model signature; topic exclusion fails closed on
      an unprovable vector.
- [ ] Per-tick file caps and size caps bound new-source work; embed failures are
      recorded on the chunk and source row.
- [ ] Corpus reads use the read pool; no writer scans in request paths.
- [ ] Disabled sources are not reindexed or deleted by queued watcher events.
- [ ] `npx vitest run lib/documents --pool=vmForks`, `npx tsc --noEmit`, and
      `npm run lint` pass.
