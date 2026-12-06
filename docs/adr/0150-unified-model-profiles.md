# ADR-0150: Unified model profiles and detailed media capabilities

Status: **Accepted**

Date: 2026-12-06

Related: [ADR-0065](./0065-image-attachments-as-disk-refs.md) (image refs),
[ADR-0066](./0066-shrink-image-attachments-at-ingest.md) (image shrink),
[ADR-0090](./0090-attachment-replay-only-newest-turn.md) (newest-turn
materialization), [ADR-0107](./0107-source-backed-model-metadata.md)
(source-backed metadata), and [ADR-0147](./0147-openrouter-provider.md)
(OpenRouter aggregation).

## Context

Model capability mapping was spread across five per-capability regex maps in
the former capability resolver, a recursive OpenRouter path, provider-specific
live-fact mapping in the catalog route, and an observed-metadata overlay. The
runtime used the static heuristic only, while the catalog and UI could show
live or observed facts. The seven boolean capabilities cannot express image
detail/resolution tiers, per-provider limits, or native PDF/audio/video input,
so media materialization had no authoritative model-side facts to consult.

Aggregators (OpenRouter, GitHub Copilot, external plugins) make the identity
problem harder: a model id may be namespaced, proxied, version-dotted, or
unknown, and an aggregator's live catalog may know native modalities that the
upstream family table cannot express.

## Decision

1. **One registry.** `lib/providers/model-profile.ts` is the single client-safe
   resolver:
   - `normalizeModelRef(provider, modelId)` canonicalizes provider aliases,
     removes `~` and `:variant` suffixes, splits OpenRouter `vendor/model`,
     canonicalizes dotted versions, and resolves a known upstream family.
   - One ordered `ModelFamilyRule` table matches family/version/provider/variant
     and returns a `ModelProfile` containing the seven boolean capabilities and
     detailed `media` facts.
   - `resolveModelProfile(provider, id, ...layers)` deep-merges static, live,
     and explicit override layers. Defined values win; undefined fields are
     skipped.
2. **Compatibility wrappers.** `modelCapabilities()` and `modelMediaProfile()`
   are thin wrappers over the same profile; `resolveModelCapabilities()` keeps
   the legacy boolean-layer API. `CAPABILITY_KEYS` and `ModelCapabilities` stay
   stable for stores, catalog routes, UI badges, and external plugins.
3. **Derived booleans.** `vision`, `files`, and `audio` are derived from the
   media profile (`image.native`, `pdf.native`, `audio.native`) so the boolean
   surface cannot disagree with the detailed surface. `tools`, `streaming`,
   `json_mode`, and `web_search` remain family-rule fields.
4. **Media facts.** The profile records image `openaiDetail`/`geminiResolution`,
   max edge/visual tokens/bytes, tokenizer family, and native PDF/audio/video
   support. OpenAI `detail: "original"` is a Responses API feature and is not
   claimed by the Chat Completions adapter. Anthropic high-resolution uses the
   model's 2576 px / 4784-token tier for Claude 4.7+; older models use 1568.
5. **Aggregator normalization.** OpenRouter known vendors delegate to the
   upstream family; unknown vendors stay `unknown` but an authoritative live
   `input_modalities` fact can grant native support with conservative detail.
   Copilot ids resolve by family, but Copilot live `supports.vision/tool_calls/
   streaming` overrides the upstream default (its o-series is text-only).
   Missing live fields stay `unknown`, not false.
6. **Authority split.** Static and live facts are the routing/gating authority;
   observed metadata is display-only and never enters the routing profile
   (ADR-0107). The catalog and saved-model responses expose a derived display
   media profile; it does not persist into `model_configs.params` (ADR-0125)
   and does not authorize a native send.
7. **Public surface.** `ProviderCatalogModel.media` is optional, preserving
   external `.cjs` providers and the `@public` `lib/providers/types.ts` contract.
8. **Agent-led and manual matching.** `normalizeModelRef` infers a family from
   a bare alias (`opus-5-5`) or a dotted alias (`xyz.opus-5.5`), retaining an
   `inferred` confidence marker. For names that still cannot be resolved,
   `model_configs.params.model_family` (`claude`, `gpt`, `gemini`, `deepseek`,
   `text`) and `params.media` provide an explicit manual override. The manual
   layer has the highest precedence, is stored in the existing encrypted params
   JSON (no migration), and still has to pass the runtime media gate. Inferred
   and manual profiles are visibly distinguishable from exact/live facts.
9. **Speed is measured, strength is tagged.** Per provider call,
   `JarelaChatModel` reports time-to-first-token, generation duration, and
   provider output tokens. `lib/providers/model-speed.ts` summarizes rolling
   p50/p90 samples and derives `speed:*` / `latency:*` tags. Speed is never
   inferred from a model name. Samples live in the existing `memory_store`
   namespace (`model-performance`), so no schema migration is required.
10. **Tags have provenance.** Capability tags (`modal:*`, `tool:calling`,
    `json:strict`, `reasoning:default`) and speed tags are derived/read-only.
    Workload tags (`workload:complex-reasoning`, `workload:coding`,
    `workload:research`, `workload:simple-chat`) are default-seeded and
    user-editable; user tags win over defaults. Auto-only namespaces
    (`cap:`, `speed:`, `latency:`) cannot be user-asserted. The effective tag
    set is what routing/display uses; manual tags are persisted in the model
    config params for this slice, with a dedicated column left as a follow-up.
11. **Current-turn media gate.** `analyzeTurnMedia` reads only the current
    turn's content; older history placeholders never create a native-media
    requirement. The router filters candidates through the resolved
    `ModelProfile` and the provider's tested emit path; run preparation
    re-checks the final pinned/override/default model; the stream re-checks the
    config resolved by name. Known-incompatible, unknown, and app-unsupported
    media fail with `media_model_incompatible`, `media_capability_unknown`, or
    `media_unsupported_by_app` instead of silently dropping to text. Images are
    emitted for every supported adapter; native PDF is emitted for Anthropic
    and native PDF/audio/video for Gemini (not its OpenAI-compatible mode).
    Other provider/kind pairs stay blocked. The current turn index is explicit,
    so retry nudges appended after the turn do not demote its media. The
    composer does the same check for an explicit agent model before clearing
    pending attachments; the server gate remains authoritative.
12. **Canonical images and provider hints.** Ingest keeps one canonical source
    up to 4096 px (ADR-0066 amended) and stores a 512 px display-only
    `thumbnail_name`; UI previews use the thumbnail, the model reads the
    canonical name. OpenAI receives the profile's `detail`, Gemini native
    receives `mediaResolution`, and Anthropic relies on the canonical size.
13. **Native media emit paths.** Images use the existing adapter path. PDF is
    emitted as an Anthropic document or Gemini inline data; Gemini also accepts
    inline audio/video. Gemini's OpenAI-compatible mode cannot carry those
    blocks and stays blocked. A provider without a tested emit path remains
    `media_unsupported_by_app` even when the model profile advertises support.
14. **Media budget charge.** Current-turn media is estimated from stored image
    dimensions capped by the model's visual-token budget; native PDF/audio/video
    use conservative per-kind defaults. The estimate enters the input/output
    ceiling and the context snapshot. Provider-specific exact accounting
    remains a follow-up.

## Consequences

- Good, because a model is described in one place; adding a family or media
  tier does not require updating four separate capability maps.
- Good, because runtime, catalog, and UI can share one resolver, and the
  boolean badges remain compatible.
- Good, because aggregator live facts can correct an upstream guess without
  inventing a new family.
- Bad, because the family table is still a maintained heuristic; unknown and
  newly released models stay `unknown` until a live fact or explicit override
  arrives.
- Bad, because PDF/audio/video materialization, canonical high-resolution image
  storage, and real media token accounting remain follow-up work. The
  current-turn compatibility gate is implemented for the image path and blocks
  unsupported kinds rather than pretending they were read.
- Neutral, because observed facts remain advisory; users see richer catalog
  warnings but automatic routing does not trust them.

## Follow-ups

- Per-candidate media token accounting and the hot-context budget integration.
- Canonical high-resolution image storage and per-provider derivatives.
- Interpretation storage for PDF/audio/video, native provider emission, and
  the compaction text + ref path for current-produced interpretations.
- Composer/model-picker preflight that mirrors the server gate for pending
  attachments.

## More Information

- Module guide: [lib/providers/Agent.md](../../lib/providers/Agent.md)
- Feature contract: [media-model-profile.json](../feature-contracts/media-model-profile.json)
