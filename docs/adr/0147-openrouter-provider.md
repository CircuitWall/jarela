# ADR-0147: Add OpenRouter as an OpenAI-compatible LLM provider

Status: **Accepted**

Date: 2026-12-05

Related: [ADR-0013](./0013-external-extension-contract.md) (external provider
contract), [ADR-0064](./0064-outbound-redaction-mask-and-rehydrate.md)
(outbound redaction), [ADR-0068](./0068-provider-auth-error-surface.md)
(provider auth errors), [ADR-0100](./0100-separate-aggregator-pricing-signals.md)
(aggregator pricing is comparison-only), [ADR-0108](./0108-deepseek-web-tool-backend.md)
(explicit tool backends), [ADR-0131](./0131-pluggable-voice-input-engines.md)
(voice engines), and [ADR-0136](./0136-openai-provider-native-web-search.md)
(provider-native hosted search is OpenAI-only).

## Context

OpenRouter exposes an OpenAI-compatible Chat Completions API at
`https://openrouter.ai/api/v1`, plus OpenAI-compatible embeddings. Jarela has a
first-class `ModelProvider` contract and an OpenAI-compatible adapter builder,
but no OpenRouter provider. The user's primary model is DeepSeek with a direct
user-owned key; OpenRouter is intended as an on-demand secondary lane for
models and capabilities DeepSeek lacks.

Three existing paths could service OpenRouter today, and none is sufficient:

- The external `~/.jarela/providers/*.cjs` contract could implement it, but it
  would duplicate the shared message, streaming, tool-fragment, usage, abort,
  redaction, and rate-limit plumbing, and would not get the first-class
  credential panel or catalog.
- The `openai` provider can be pointed at OpenRouter with `params.base_url`,
  but model IDs are namespaced (`anthropic/claude-sonnet-4.6`), the OpenAI
  capability heuristics reject those IDs (vision and catalog filtering), and
  the shared credential/env name is misleading.
- A new transport would duplicate an API that is already OpenAI-compatible.

OpenRouter's media APIs (speech, transcription, image generation) are separate
surfaces and are deliberately out of scope for this decision; they reuse the
same integration credential but add their own engines/backends in follow-up
changes.

## Decision

1. **First-class built-in provider.** Add `lib/providers/openrouter.ts` built on
   `makeOpenAICompatProvider("openrouter", "https://openrouter.ai/api/v1", { "X-OpenRouter-Title": "Jarela" })`.
   Register it statically in `lib/providers/builtins.ts`; callers continue to
   reach it through `getProvider()` so rate limiting and redaction apply. The
   adapter inherits `chat`, `invoke`, `streamInvoke`, and `embed` from the
   shared OpenAI-compatible builder. OpenAI-only hosted search is disabled for
   this provider by the compat builder.
2. **Catalog through the adapter.** Implement `listModels()` by fetching the
   public `GET {base}/models` endpoint. Map `context_length`,
   `top_provider.max_completion_tokens`, `architecture.input_modalities`, and
   `supported_parameters` into `ProviderCatalogModel`. The existing catalog
   route's default path already calls `listModels()` for providers without a
   dedicated switch case, so no route-specific branch is added. The endpoint is
   public; a bearer token is sent only when a key is available. Embedding
   models are not part of this chat catalog; they are discovered separately at
   `/api/v1/embeddings/models` and selected explicitly by model config.
3. **Namespaced capability and limit resolution.** OpenRouter model IDs are
   `vendor/model`. `modelCapabilities()` delegates known vendors (`anthropic`,
   `openai`, `google` → `gemini`, `deepseek`) to the existing upstream
   heuristics. Unknown vendors return conservative `vision: false`,
   `tools: true`, `streaming: true`, and no web search. Live catalog facts are
   layered over the static heuristic by `resolveModelCapabilities()`, so the
   catalog and UI reflect provider claims. `getKnownModelLimits()` may resolve
   namespaced IDs to the upstream static tables for offline fallback, stripping
   `:free`/`:batch` variants and canonicalizing Claude dotted versions.
4. **Credential integration and health probe.** Add `openrouter` to
   `PROVIDER_ENV` (`OPENROUTER_API_KEY`), the provider→integration map, and the
   `INTEGRATIONS` registry. The credential probe calls
   `GET https://openrouter.ai/api/v1/auth/key` with the bearer key; `/models` is
   public and would not validate a key. `OPENROUTER_API_KEY` is deliberately not
   added to `lib/env/allowlist.ts`: provider keys stay out of env-sync and
   subprocess injection, matching the existing provider keys.
5. **Pricing stays comparison-only.** OpenRouter already appears in the
   aggregator pricing feed. It is not added to `EXPECTED_PROVIDERS` or used as a
   direct rate source, preserving ADR-0100's separation between provider-page
   rates and aggregator signals.
6. **Stream normalization.** The shared OpenAI-compatible parser is extended to
   read OpenRouter's `delta.reasoning` and `delta.reasoning_details` as
   `thinking` events and to emit exactly one terminal `stop`. OpenRouter's
   final usage chunk repeats `finish_reason` in a content-free choice, which
   would otherwise produce a second stop. Thinking text still round-trips as
   `reasoning_content`, which OpenRouter accepts as an alias.
7. **Provider tool cap.** OpenRouter is added to the OpenAI-compatible provider
   set in `lib/providers/tool-limit.ts`, so its 128-tool hard limit applies.
8. **Media stays explicit.** Speech-to-text, text-to-speech, and image
   generation are not part of this provider. They reuse the same integration
   credential but require their own engine/backend contracts and explicit user
   selection; no silent fallback from chat to a paid media endpoint.

## Consequences

- Good, because OpenRouter models become selectable, redacted, and rate-limited
  through the same path as every other built-in provider, with no duplicated
  transport.
- Good, because the existing catalog route, credential panel, onboarding
  wizard, and health probe discover the provider without new APIs.
- Good, because DeepSeek-direct remains the default model and OpenRouter is an
  additional provider/model config, not a replacement.
- Bad, because static capability heuristics cannot be exact for a 400+ model
  aggregator; the live catalog is authoritative, and routing may be
  conservative for unknown vendors.
- Bad, because the model catalog endpoint is public but the credential probe
  needs a real key; a missing key still permits catalog browsing.
- Neutral, because OpenRouter exposes multiple upstream routes per model; the
  adapter's transport is stable but latency, data policy, and exact pricing can
  differ by route.

## Considered Options

1. **External `.cjs` plugin** — no in-tree change, but it cannot reuse the
   shared adapter internals and loses the built-in credential/catalog/health
   surfaces. Rejected.
2. **OpenAI provider with `base_url`** — zero code, but capability detection,
   catalog filtering, credential labeling, and env naming are wrong for
   namespaced IDs. Rejected as the supported path; still useful as a temporary
   manual experiment.
3. **A new OpenAI-compatible transport** — duplicates code and drifts from the
   shared stream/tool/usage contract. Rejected.

## More Information

- OpenRouter API documentation: <https://openrouter.ai/docs>
- OpenRouter model catalog: <https://openrouter.ai/api/v1/models>
- Extension contract: [docs/EXTENDING.md](../EXTENDING.md)
- Provider adapter guide: [lib/providers/Agent.md](../../lib/providers/Agent.md)
