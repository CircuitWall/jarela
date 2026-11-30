---
description: "Use when: implementing, fixing, or testing embedding providers, local inference, stored-vector maintenance, or the message embedding queue in lib/embeddings/"
tools: [read, edit, search, execute]
reasoning-effort: high
---

# Embeddings Agent

Scope: `lib/embeddings/` — embedding-client resolution, bundled local inference,
stored-vector maintenance, the message embedding job queue, and the recall
helpers shared by memory search and document indexing.

Follow [AGENTS.md](../../AGENTS.md), [the database guide](../db/Agent.md), and
[the stores guide](../stores/Agent.md). Provider adapters live in
[lib/providers](../providers/Agent.md); this module decides which embedder a
call uses and how vectors are maintained. The unified model decision is
[ADR-0095](../../docs/adr/0095-unified-embedding-model.md); recall scoping is
[ADR-0119](../../docs/adr/0119-targeted-recall-candidates.md).

## Contracts and patterns

### 1. Embedding-client resolution and precedence

[local.ts](./local.ts) is only the bundled backend.
[index.ts](./index.ts) owns the decision: bundled Jarela Local when enabled,
otherwise `EMBEDDING_MODEL_CONFIG`, then the persisted app-level selection, then
the default chat model when it supports embeddings, then the first configured
model with an embed API. A missing or failing client is a supported state:
`embed()`, `embedQuery()`, and `embedOne()` return `null`; callers fall back to
keyword or substring search. Never turn "no embedder configured" into a thrown
error on the recall path.

### 2. Bundled local inference

Jarela Local runs the pinned Xenova/multilingual-e5-small model (384
dimensions, q8) through
`@huggingface/transformers`, an on-demand runtime package installed from the
packages directory ([ADR-0122](../../docs/adr/0122-on-demand-heavy-runtimes.md)).
Model assets are downloaded or bundled separately
([ADR-0101](../../docs/adr/0101-on-demand-local-embedding-model.md)). Inputs use
the `passage:` / `query:` prefixes, split into 500-token windows with 32 tokens
of overlap, and average window vectors weighted by token count before L2
normalization. Inference runs on the main thread in batches of four, with a
timer-phase yield in the tokenize/window/decode preparation loop and a yield
between inference batches. Do not raise the batch size or remove the yields
without event-loop evidence; the watchdog threshold is 1000ms.

### 3. Stored-vector signatures and maintenance

Every vector is tied to the model that produced it. Message vectors record the
signature in `message_embedding_jobs.model_signature`; the active signature is
persisted in app settings. A change of signature rewrites memory vectors through
the parsed memory cache, while the common path never loads message vectors into
process memory ([ADR-0119](../../docs/adr/0119-targeted-recall-candidates.md)).
Instead [reembedStaleVectors](./index.ts) selects candidates in SQL on the read
pool: null embeddings, dimension mismatches, and model swaps. Null and dimension
scans each have their own ten-minute cooldown, and the stored signature is
updated only after no old-signature message jobs remain. A failure backs the
pass off for 60 seconds.

### 4. Message embedding job queue

Messages are embedded asynchronously through
[message-embedding-jobs.ts](../stores/message-embedding-jobs.ts). Jobs move
`pending → processing → done`, with `failed` and `skipped` as terminal states for
unretryable content. Claims take a lease; failures use exponential backoff. A
missing runtime package or unavailable model is retryable
(`RuntimePackageUnavailableError` and `ModelNotReadyError` are transient), while
validation and non-retryable provider errors are terminal. Re-enqueueing with
`force` resets attempts and is the recovery path for rows that failed before the
runtime was installed. Empty transcript content is `skipped`, not embedded.

### 5. Best-effort embedding and failure classification

[embedBestEffort](./index.ts) retries transient failures (429/5xx/network) with
250ms/1s/4s backoff, then halves a failing batch so one bad input cannot poison
its batchmates. It returns one slot per input plus `terminal[]` flags; callers
persist whichever vectors came back and surface the aggregate error on the source
row. Missing provider configuration is reported as a non-terminal failure because
fixing the configuration should let a later pass retry it.

### 6. Recall and search scoping

[searchMemory](./index.ts) is the one search behind proactive recall,
`memory_search`, `memory_list` with a term, and the Memory panel. Automatic
recall scopes candidates to the current thread plus a 30-day window (2,000
messages); deep search caps at 5,000, with full-text candidates added for older
lexical matches. Memory entries come from the parsed memory cache; messages come
from the read pool. Keyword and literal passes cover rows that are not embedded
yet. Bundled local embeddings use a calibrated chat floor (0.84) instead of the
provider default. Results are deduplicated by an 80-character content prefix,
keeping the newest row.

### 7. Process caches and test seams

`embeddingCache` memoizes pure (model, text) vectors, and
`createContentCache` bounds it by entry count. The memory vector cache
is write-through from the owning stores. Message-vector cache hooks are
deliberate no-ops because message vectors are never held in process memory.
`_resetEmbeddingCache`, `_resetEmbedCaches`, and `_resetReembedState` are
test-only seams; production code must not call them.

## Anti-patterns

- **Loading every stored message vector for maintenance.** A 12k-row scan plus
  JSON parsing froze the event loop for seconds. Select candidates in SQL on the
  read pool and load only what must be rewritten.
- **Raising the local inference batch size without measuring.** Each batch blocks
  the main thread. Use the event-loop watchdog to justify any change; four
  windows is the current measured ceiling.
- **Treating an installable runtime or missing model as terminal.** The user can
  install the package or download the model later. Keep the job pending through
  the backoff path.
- **One job lookup per message in a loop.** It is an N+1 query over the whole
  history. Filter in SQL and enqueue only candidates.
- **Deciding staleness by dimension alone.** Two models can share a dimension;
  the signature is the identity. A same-dimension model swap must still rewrite.
- **Throwing from a best-effort embed path.** Recall must degrade to keyword
  search, not fail the turn.
- **Reading growing message tables on the synchronous writer in request paths.**
  Use `readAppRows` ([read-pool.ts](../db/read-pool.ts)).
- **Removing the 60-second failure cooldown or the scan intervals.** An
  unavailable provider would then be retried on every recall.

## File map

| Concern | Files |
| --- | --- |
| Client resolution, maintenance, queue, recall | [index.ts](./index.ts), [index.test.ts](./index.test.ts) |
| Bundled local inference | [local.ts](./local.ts), [local.test.ts](./local.test.ts), [local.integration.test.ts](./local.integration.test.ts) |
| Model download/readiness | [local-model.ts](./local-model.ts), [local-model-assets.mjs](./local-model-assets.mjs), [ensure-local.ts](./ensure-local.ts) |
| Constants and cache | [constants.ts](./constants.ts), [cache.test.ts](./cache.test.ts) |
| Provider HTTP retry helper | [fetch-with-retry.mjs](./fetch-with-retry.mjs), [fetch-with-retry.test.mjs](./fetch-with-retry.test.mjs) |
| Recall-scope and performance tests | [recall-scope.test.ts](./recall-scope.test.ts), [performance.test.ts](./performance.test.ts) |

## Testing requirements

- Run `npx vitest run lib/embeddings --pool=vmForks`. The local-model integration
  test is environment-gated; the performance benchmark runs only when
  `JARELA_BENCHMARK_EMBEDDINGS` is set.
- Cover resolution precedence and the no-provider fallback; assert `null`, not a
  throw, from `embed()` and `embedQuery()`.
- Cover local window splitting, multi-batch averaging, normalization, the
  preparation yield, and the missing-runtime recovery
  ([local.test.ts](./local.test.ts)).
- Cover every job transition, lease expiry, backoff, terminal versus retryable
  failure, force re-enqueue, and the null-embedding recovery
  ([index.test.ts](./index.test.ts)).
- Cover signature swaps with a partial failure: the stored signature must not
  advance while old-signature jobs remain, and the next pass must retry.
- Cover recall scoping, deduplication, literal/keyword fallbacks, and the local
  chat floor.
- Run `npx tsc --noEmit` and `npm run lint` before treating a change as complete.

## Review checks

- [ ] Client resolution precedence is unchanged; a missing provider returns
      `null` and callers degrade to keyword search.
- [ ] Maintenance selects candidates in SQL on the read pool; no full message-
      vector load and no per-row job query.
- [ ] Null and dimension scans keep their ten-minute cooldowns; failures keep the
      60-second backoff.
- [ ] The stored signature advances only after old-signature jobs finish.
- [ ] Local inference keeps the measured batch size and yields; vector math is
      unchanged.
- [ ] Runtime/model-not-ready failures stay retryable; only non-retryable errors
      are terminal.
- [ ] Every job transition and recovery path has a focused test.
- [ ] `npx vitest run lib/embeddings --pool=vmForks`, `npx tsc --noEmit`, and
      `npm run lint` pass.
