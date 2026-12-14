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
model with an embed API. OpenRouter is skipped in the chat-model fallback unless
`params.embedding_model_id` is explicit: its namespaced ids are chat ids and a
request to `/embeddings` fails silently. A missing or failing client is a
supported state:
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
normalization.

Inference runs in a dedicated `worker_threads` worker
([local-inference-worker.mjs](./local-inference-worker.mjs)) so ONNX work can
never block HTTP handlers, SSE streams, or agent timers. The worker resolves
the runtime package with `createRequire` (managed packages dir, then app root,
with an operator-set `JARELA_PACKAGES_DIR` authoritative), owns the pipeline,
and serializes requests so one extractor is never invoked concurrently. The
main thread checks `requireLocalModelRoot()` before spawning, so a missing
model still throws the transient `ModelNotReadyError` and starts the download;
a missing runtime is rebuilt as the real `RuntimePackageUnavailableError` so
the job queue keeps it retryable. One worker is spawned lazily and unref'd while
idle. After a 5-minute request timeout, or at server shutdown, the worker is
retired, not terminated: the main thread posts `{ type: "stop" }`, the worker
finishes the batch in flight, skips the rest, and closes its port so the thread
exits on its own. Never call `worker.terminate()` on it: terminating a thread
while onnxruntime-node is inside a native call aborts the whole server process
(SIGABRT from an uncaught `Napi::Error`), which restarts the service and
re-locks a PIN-wrapped master key. While a retired worker is still exiting no
second worker is spawned (calls run in-process); a crash sets a 60-second
cooldown before the next respawn. `stopLocalInferenceWorker()` is the shutdown
hook.

`embedLocallyInProcess` in [local.ts](./local.ts) is the fallback: it runs on
the main thread in batches of four, with a timer-phase yield in the
tokenize/window/decode preparation loop and a yield between inference batches.
`embedLocally` uses it when `JARELA_LOCAL_EMBEDDING_WORKER=0`, when no worker
file resolves, or when the worker fails to start or crashes. On the worker path
`embedLocally` sends at most 32 texts per request, one request per slice in
order ([ADR-0153](../../docs/adr/0153-embedding-failures-terminal-only-for-content.md);
about 4 s at the measured 7.3 chunks/s), so the 5-minute timeout detects a
stalled worker, not a large document. A failure in any slice rejects the whole
call. The worker-path
override for tests and packaging is `JARELA_LOCAL_EMBEDDING_WORKER_PATH`. Both
paths run the same `embedTextsInWorker` and `createFeatureExtractor` exported by
the worker file; the fallback only adds hooks for its yields and the blocking-work
label, and the worker starts its protocol only when spawned with `modelRoot` in
`workerData`. Keep both paths' windowing, averaging, and vector math identical; do not raise the
fallback batch size or remove its yields without event-loop evidence; the
watchdog threshold is 1000ms.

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

A single-input failure is terminal only when the input is at fault
([ADR-0153](../../docs/adr/0153-embedding-failures-terminal-only-for-content.md)).
[failure-class.ts](./failure-class.ts) decides, given whether the error is
transient and whether the active client is the bundled local one. From the local
model only its three content messages (empty text, non-finite value, zero
vector) are terminal. For providers a non-transient failure is terminal except
programming errors (`TypeError`, `RangeError`, and so on) and Node `ERR_*`
codes. Never revert to `!isTransient(err)`: one `TypeError` froze 111,230 chunks.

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
- **Raising the fallback inference batch size without measuring.** Each batch
  blocks the main thread. Use the event-loop watchdog to justify any change;
  four windows is the current measured ceiling. The worker path is off the
  main thread and must keep the same vector semantics, not add yields.
- **Doing bundled inference on the main thread when the worker is available.**
  The in-process path is only the fallback for a disabled, missing, or crashed
  worker; it is not the normal path.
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
| Bundled local inference | [local.ts](./local.ts), [local.test.ts](./local.test.ts), [local-inference-worker.mjs](./local-inference-worker.mjs), [local-inference-worker.test.ts](./local-inference-worker.test.ts), [local.integration.test.ts](./local.integration.test.ts) |
| Terminal-failure classification (ADR-0153) | [failure-class.ts](./failure-class.ts), [failure-class.test.ts](./failure-class.test.ts) |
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
  ([local.test.ts](./local.test.ts)). That file pins the in-process fallback
  with `JARELA_LOCAL_EMBEDDING_WORKER=0`.
- Cover the worker protocol in
  [local-inference-worker.test.ts](./local-inference-worker.test.ts): worker
  output matches in-process output (including multi-window, multi-batch text),
  unit normalization, a missing runtime mapping to
  `RuntimePackageUnavailableError`, and fallback when the worker file is
  missing or fails to start. Use a deterministic fake runtime package; do not
  spawn the real ONNX model there.
- Keep the real-model check in [local.integration.test.ts](./local.integration.test.ts)
  environment-gated; it exercises the normal `embedLocally` path (the worker)
  when both the model and the runtime are installed.
- Cover every job transition, lease expiry, backoff, terminal versus retryable
  failure, force re-enqueue, and the null-embedding recovery
  ([index.test.ts](./index.test.ts)).
- Cover signature swaps with a partial failure: the stored signature must not
  advance while old-signature jobs remain, and the next pass must retry.
- Cover recall scoping, deduplication, literal/keyword fallbacks, and the local
  chat floor.
- Run `npx tsc --noEmit` and `npm run lint` before treating a change as complete.

## Review checks

- [ ] Root workflow followed: tier classified from every module touched, chief-of-staff workflow used when two or more modules change, and each `npm run check:impact` follow-up done or recorded (see Module review and feature contracts in AGENTS.md).
- [ ] Client resolution precedence matches the documented order, including the
      explicit OpenRouter embedding-model requirement; a missing provider returns
      `null` and callers degrade to keyword search.
- [ ] Maintenance selects candidates in SQL on the read pool; no full message-
      vector load and no per-row job query.
- [ ] Null and dimension scans keep their ten-minute cooldowns; failures keep the
      60-second backoff.
- [ ] The stored signature advances only after old-signature jobs finish.
- [ ] Bundled inference runs in the worker with the in-process fallback; both
      paths keep identical windowing, averaging, and vector math.
- [ ] The fallback keeps the measured batch size and its yields; the worker
      path is not given per-batch yields.
- [ ] Worker failures fall back in-process without respawning or logging on
      every call; a missing runtime still surfaces
      `RuntimePackageUnavailableError` and stays retryable.
- [ ] Runtime/model-not-ready failures stay retryable; only failures of the
      input itself are terminal (`failure-class.ts`).
- [ ] Each worker request carries at most 32 texts.
- [ ] Every job transition and recovery path has a focused test.
- [ ] `npx vitest run lib/embeddings --pool=vmForks`, `npx tsc --noEmit`, and
      `npm run lint` pass.
