# ADR-0149: Pluggable image-generation backends and OpenRouter images

Status: **Accepted**

Date: 2026-12-05

Related: [ADR-0017](./0017-voice-via-gemini.md) (Gemini media tools),
[ADR-0064](./0064-outbound-redaction-mask-and-rehydrate.md) (outbound
redaction), [ADR-0108](./0108-deepseek-web-tool-backend.md) (explicit opt-in
backends), and [ADR-0147](./0147-openrouter-provider.md) (OpenRouter provider).

## Context

`generate_image` calls Google Gemini and Imagen directly: it owns the request
shapes, credential lookup, response parsing, and error handling in one tool
file. OpenRouter exposes a dedicated image endpoint (`POST /api/v1/images`) and
a public image-model catalog (`GET /api/v1/images/models`). The user wants
OpenRouter as an on-demand image lane, selectable as a global default from the
Tools settings with the same provider-tagged option lists used for voice — and
explicitly prefers one interface with multiple implementations over provider
conditionals.

Google's Gemini API does not expose a reliable image-output capability flag, so
its image models stay curated. OpenRouter's catalog is discovered live.

## Decision

1. **One backend contract, multiple implementations.**
   `lib/tools/web/image-backends.ts` defines `ImageGenerationBackend`
   (`id`, `defaultModel`, `generate({ prompt, model, count, aspectRatio })`)
   and an `IMAGE_BACKENDS` registry with:
   - `google`: the existing Gemini `generateContent` and Imagen `predict`
     request logic, unchanged in behavior; default `gemini-2.5-flash-image`.
   - `openrouter`: `POST https://openrouter.ai/api/v1/images` with
     `response_format: "b64_json"`; default `google/gemini-2.5-flash-image`.
   `generate_image` resolves a backend and calls it; it no longer owns
   provider request shapes.
2. **Explicit selection, no silent failover.** Provider resolution order is:
   the `provider` argument, then the provider inferred from a namespaced
   `vendor/model` id, then the global Tools setting, then `google`. A model
   that conflicts with an explicit provider is an error. The tool never picks a
   backend because a key happens to exist.
3. **b64 responses only.** The OpenRouter backend requests `b64_json`, decodes
   `data[].b64_json`, and writes local files through `writeBinaryFile`. It does
   not fetch provider-supplied URLs in this cut. A response with no image is an
   error, and a missing `media_type` defaults to `image/png`.
4. **Credentials and redaction.** The OpenRouter backend resolves through
   `resolveProviderApiKey("openrouter", …)` (params → integration →
   `OPENROUTER_API_KEY`), sends the key only in the server-side Authorization
   header, masks the prompt with `maskOutboundText`, and redacts the key from
   upstream error text. The key never reaches the browser or tool output.
5. **Global Tools setting.** Add `JARELA_IMAGE_PROVIDER` (`google` |
   `openrouter`, default `google`) and `JARELA_IMAGE_MODEL` (empty = backend
   default). Both are ordinary env overrides and require no schema migration.
   The Tools settings card renders one grouped selector
   (`components/tools/ImageModelSetting.tsx`) that writes both variables in one
   `PATCH /api/v1/env` request; reset clears both.
6. **Capability catalog.** `GET /api/v1/images/models` merges curated Google
   image models with OpenRouter's public `/images/models` catalog into the same
   provider-tagged `{ provider, id, label }` rows used by the voice catalog.
   The route is cached for ten minutes, supports `?fresh=1`, and keeps the
   Google rows with an `error` field when OpenRouter discovery fails. Saved or
   custom ids stay selectable through `withSavedImageModel`.
7. **No persistence change.** The image default is a runtime setting, not agent
   config. Existing installations keep Google as the default with no migration.

## Consequences

- Good, because image providers sit behind one registered contract; adding a
  backend does not add branches to the tool or UI.
- Good, because the user can choose a global default from live model lists and
  still override provider/model per call.
- Good, because the OpenRouter prompt crosses the same masking and credential
  boundary as chat and voice.
- Bad, because OpenRouter image parameters vary by model (`n`, aspect ratio,
  and format support are model-dependent); the tool passes them through and
  surfaces upstream errors instead of normalizing per model.
- Bad, because the Gemini catalog is curated and can lag new Google image
  models; saved ids remain usable, and the list is a UI convenience rather than
  a hard allowlist.
- Neutral, because only base64 image responses are supported in this cut;
  URL-only models need a follow-up with an explicit fetch policy.

## Considered Options

1. **Add an OpenRouter branch inside `generate_image`.** Smallest diff, but it
   repeats the provider-conditional pattern the voice work replaced and makes a
   third backend harder to add. Rejected.
2. **Infer the provider from whichever credential is configured.** Convenient,
   but it changes behavior based on secrets present and makes billing
   surprises possible. Rejected; selection is explicit.
3. **Per-agent image model field.** More flexible, but image generation is a
   global tool concern and the user chose a global Tools setting. Rejected for
   this cut.

## More Information

- OpenRouter image documentation: <https://openrouter.ai/docs/guides/overview/multimodal/image-generation>
- Tools module guide: [lib/tools/Agent.md](../../lib/tools/Agent.md)
- API routes: [app/api/Agent.md](../../app/api/Agent.md)
