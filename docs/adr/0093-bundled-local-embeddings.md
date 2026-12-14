---
status: accepted
date: 2026-10-07
---

# Bundle a local document embedding model

## Context

Local-folder RAG currently resolves embeddings through configured providers. Users need an option that keeps document and query text inside Jarela, works without a separate model server, and is present in the installed distribution rather than downloaded at first use.

## Decision

Ship the quantized `Xenova/multilingual-e5-small` ONNX model with Jarela and run it through Transformers.js in the existing Node process. It supports about 100 languages, emits 384-dimensional vectors, has a 512-token context, and the upstream model card declares MIT. E5 requires `query: ` on retrieval inputs and `passage: ` on indexed chunks, including every token window. Pin the upstream revision and verify each model/tokenizer asset before packaging. Keep generated assets under the ignored `.jarela-assets/` directory; do not commit model binaries. The normal build prepares the assets, and postbuild copies them into `.next/standalone/` so npm, portable/native archives, and Docker inherit the same bundle. Model downloads retry transient upstream failures (network errors, timeouts, 408/425/429/5xx) with bounded exponential backoff, and CI/release workflows cache the verified assets keyed on the pinned preparation script so a Hugging Face outage does not block a release; restored assets are re-verified before use. Standalone bundles keep only the onnxruntime-node binding for the build platform/arch and omit the unused onnxruntime-web browser backend and any traced `.git`; postbuild prunes these deterministically and fails the build if the footprint check finds leftovers, so each native/portable/Docker bundle is built on its target platform.

> **Amended 2026-10-15 by [ADR-0101](0101-on-demand-local-embedding-model.md)**: the model is no longer bundled by default. It is downloaded and verified on first use of Jarela Local. `JARELA_BUNDLE_LOCAL_EMBEDDING=1` restores bundling for offline builds.

Set Transformers.js to use the local model path and disable remote model loading. No Python process, Ollama service, or network request is used for inference. The Node package uses ONNX Runtime's in-process Node binding.

> **Amended 2026-11-30:** inference runs in a `worker_threads` worker inside the
> same Node process so it cannot block the server event loop. The original
> in-process path remains as a fallback when the worker cannot start. Model
> assets, the on-demand runtime package, and vector semantics are unchanged.

> **Amended 2026-12-14:** the worker is never `terminate()`d. Terminating a
> thread while onnxruntime-node is inside a native call aborts the whole
> server process (SIGABRT, `Napi::Error` thrown from the addon's own catch
> handler), which was restarting the service after every request timeout and
> shutdown. The main thread now posts a `stop` message; the worker finishes the
> batch in flight and closes its port. The server shutdown sequence stops it
> before the database closes. Model assets, the runtime package, and vector
> semantics are unchanged.

Expose the bundled model as an explicit Documents embedding selection. Keep `Auto` and existing provider selection precedence unchanged. Split long inputs into overlapping tokenizer windows before inference and average window vectors into one normalized vector per indexed chunk.

Store this Documents-only choice separately from the existing app-wide embedding model setting. Selecting Jarela Local must not change the embedding backend used for memory or conversation-message vectors.

> **Amended 2026-10-08 by [ADR-0095](0095-unified-embedding-model.md)** — the selection is now shared by documents, memory, and conversation messages.

Changing the selected embedding model does not trigger an automatic full-corpus rescan. The user can run Reindex on each source; that action force-rebuilds vectors even when content is unchanged. Remote-source Reindex refreshes the source and backfills unchanged chunks after clearing their previous vectors. Filesystem watchers remain content-change triggers, not model-change triggers. Background sweeps continue to backfill chunks whose embeddings are null.

## Consequences

* Good, because local embeddings need no configured provider key or external inference service.
* Good, because source checkouts and published distributions obtain the same pinned model artifacts and verify their hashes.
* Bad, because the bundled model adds about 118 MB of quantized weights and 17 MB of tokenizer data to each distribution, and a clean build needs access to the pinned public model artifacts.
* Bad, because the multilingual model is larger than the previous 23 MB English model; users can still choose a configured provider model instead.
* Neutral, because changing embedding models remains an explicit source-by-source reindex operation to avoid unexpectedly reprocessing large corpora.
