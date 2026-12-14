# ADR-0153: Embedding failures are terminal only when the chunk is at fault

Status: **Accepted**

Date: 2026-12-14

Related: [ADR-0093](./0093-bundled-local-embeddings.md) (bundled local
embeddings; the worker), [ADR-0133](./0133-document-index-lifecycle.md)
(document index lifecycle), [ADR-0122](./0122-on-demand-heavy-runtimes.md)
(on-demand runtimes).

## Context

`document_chunks.embed_failed_at` marks a chunk as permanently failed so the
indexer stops re-submitting it on every tick. `embedBestEffort` set it for any
single-input failure that was not on a short transient list (429, 5xx, network):
`terminal = !isTransient(error)`. That is correct for a provider rejecting one
input. It is wrong for a code bug, a missing runtime, or a configuration error,
which say nothing about the chunk.

One vClaw install shows the cost. A single `TypeError [ERR_INVALID_ARG_TYPE]`
(`The "path" argument must be of type string or an instance of URL`) in the local
embedding path marked **111,230 chunks** terminally failed on 2026-12-04 and
2026-12-07, in two large folder sources. The bug was later fixed, but those chunks
stay out of semantic search, because `listUnembeddedChunks` skips every row with
`embed_failed_at`. In total 121,132 of 308,741 chunks (39%) were frozen: 111,230
by that error, 9,857 by `cannot embed empty text with the local model` (a true
content failure), and the rest by a missing runtime and a provider configuration
error.

The same install timed out twice with `local inference worker timed out after 5
minutes`. `backfillDocumentEmbeddings` embeds every missing chunk of a document
in one worker request, and the request carries one 5-minute budget. Measured on
chunk-sized text (2,765 characters) with the real model on a loaded laptop, the
worker embeds 7.3 chunks per second. The install holds seven documents of more
than 2,000 chunks (largest 3,077) and two pending documents of 2,443 chunks each,
which need about 335 seconds. They time out every time, and before ADR-0093's
cooperative stop each timeout also aborted the server.

## Decision

1. **Terminal means the input is at fault.** `lib/embeddings/failure-class.ts`
   decides. For the bundled local model only three failures are terminal, the
   messages the worker raises about the input itself (empty text, a non-finite
   value, a zero vector). Any other local failure is ours and stays retryable.
   For providers the existing rule stands (a non-transient failure of a single
   input is terminal), except programming errors (`TypeError`, `RangeError`,
   `ReferenceError`, `SyntaxError`, `EvalError`, `URIError`) and Node `ERR_*` codes,
   which are never about the request.
2. **Frozen chunks heal without a migration.** `listUnembeddedChunks` also
   returns a terminally failed chunk when its error is not one of the recognized
   content messages and its failure is older than seven days. The document is
   already revisited every tick when it has missing embeddings, and the indexer
   already caps work at 50 documents per source per tick, so recovery is bounded
   and needs no schema change and no data migration. A chunk that fails again is
   marked again and waits another seven days.
3. **Requests are bounded.** `embedLocally` sends the worker at most 32 texts per
   request (about 4.4 s at the measured rate), so the 5-minute timeout detects a
   stalled worker instead of a large document. The indexer embeds a document in
   slices of 100 chunks and saves each slice before starting the next, so a
   restart keeps the progress of a document that takes minutes.

## Consequences

- A bug can no longer freeze a corpus. The worst case is a bounded, weekly retry.
- A provider that rejects many chunks (for example input too long) is retried once
  a week per chunk. The retry cost is one request per chunk per week, inside the
  existing per-tick caps.
- Recovery of an affected install happens by itself after upgrading, at the
  indexer's normal pace; the 111k chunks above need about four hours of local
  inference. `Reindex` on a source still forces an immediate rebuild.
- The set of content messages is a closed list in code, kept in step with the
  worker by a test. A new content failure must be added there, or it will be
  retried weekly (safe, not silent).
- No schema, migration, or new process.

## Alternatives considered

- **Reset `embed_failed_at` in a versioned migration.** Rejected: it touches
  every user's table at upgrade, retries rows whose failure was legitimate, and
  cannot distinguish them without matching error text anyway.
- **Never mark failures terminal.** Rejected: a permanently bad input would be
  re-submitted every tick, which costs a provider call each time.
- **Add a `failure_kind` column.** Rejected for now: the exact message list
  already separates the cases, and a column needs a migration (ADR-0117) for no
  extra information.
- **Raise the 5-minute timeout.** Rejected: it hides a stall behind a larger
  number and still scales with document size.
