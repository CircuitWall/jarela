# ADR-0148: Add explicit voice output engines and OpenRouter STT/TTS

Status: **Accepted**

Date: 2026-12-05

Related: [ADR-0017](./0017-voice-via-gemini.md) (Gemini voice),
[ADR-0131](./0131-pluggable-voice-input-engines.md) (pluggable STT engines),
[ADR-0132](./0132-browser-voice-and-delivery-notes.md) (browser voice and
delivery), [ADR-0147](./0147-openrouter-provider.md) (OpenRouter provider),
[ADR-0064](./0064-outbound-redaction-mask-and-rehydrate.md) (outbound
redaction), and [ADR-0108](./0108-deepseek-web-tool-backend.md) (explicit
opt-in backends).

## Context

Voice input already has pluggable engines (`gemini`, `browser`, `whisper`) from
ADR-0131, but the reply voice engine is not configurable: it is inferred from
the STT engine in `lib/voice/tts/engine.ts`, and the TTS route calls Gemini
directly and always returns WAV. `generate_voice` is likewise Gemini-only.

OpenRouter exposes OpenAI-compatible speech endpoints: multipart
`POST /api/v1/audio/transcriptions` for STT and `POST /api/v1/audio/speech` for
TTS, with model discovery under `/audio/transcriptions/models` and
`/audio/speech/models`. The user wants OpenRouter as an on-demand lane and
explicitly prefers one interface with multiple implementations (capable model
backends vs browser), not provider conditionals spread through routes and UI.

## Decision

1. **One engine contract, multiple implementations.** Client-safe descriptors
   live in `lib/voice/stt/types.ts` and `lib/voice/tts/engine.ts`; server
   implementations live in `lib/voice/stt/server-engines.ts` and
   `lib/voice/tts/server-engines.ts`. Browser speech recognition and device
   synthesis stay client-only. Routes resolve an engine and call a shared
   `transcribe()` / `synthesize()` shape instead of adding provider branches.
2. **Explicit TTS engine.** Add `voice_tts_engine` (`gemini`, `openrouter`,
   `browser`) to the agent config. When it is absent, resolve the legacy
   inference from `voice_stt_engine` so existing agents speak exactly as
   before. Spoken replies are no longer permanently coupled to the input
   engine.
3. **Dedicated OpenRouter fields.** Reuse of `voice_model` / `voice_name` /
   `voice_stt_model` would send Gemini identifiers to OpenRouter and break
   `generate_voice`. Add `voice_openrouter_stt_model` (default
   `openai/whisper-1`), `voice_openrouter_tts_model` (default
   `google/gemini-2.5-flash-tts`), `voice_openrouter_voice` (default `Kore`),
   and `voice_tts_format` (`mp3` default, `wav` allowed; raw PCM is rejected
   because the client buffers into `<audio>`). Existing Gemini fields remain
   Gemini-only.
4. **Additive persistence.** One migration adds the columns, backfills
   `voice_tts_engine` from the legacy inference, and leaves every existing row
   behavior-compatible. The upsert row literal, serializer, payload
   passthrough, editor, and tests change together.
5. **OpenRouter STT.** Post multipart `file`, `model`, and optional `language`
   to `/api/v1/audio/transcriptions`. Accept the compressed recording formats;
   do not inherit Whisper's WAV-only rule. A missing key is a 400, provider
   failures a 502.
6. **OpenRouter TTS.** Post `model`, `input`, `voice`, `response_format`, and
   (when supplied) `instructions` to `/api/v1/audio/speech`. Mask text before
   sending. Return the upstream `audio/mpeg` / `audio/wav` content type; wrap or
   reject raw PCM. If the model rejects the requested playable container, retry
   once with the other container (`mp3` ↔ `wav`); the OpenRouter engine's
   declared default is `wav` because the default speech model advertises it.
   Browser synthesis remains client-side, and the existing Gemini fallback is
   preserved when a device cannot synthesize.
7. **Credentials.** Resolve through the shared
   `resolveProviderApiKey("openrouter", …)` path (params → integration →
   `OPENROUTER_API_KEY`); never send a key to the browser and never add it to
   the env-sync/subprocess allowlist.
8. **generate_voice.** Use the server TTS registry so an agent configured for
   OpenRouter gets OpenRouter audio; browser falls back to Gemini.
   Multi-speaker input stays Gemini-only and returns a clear error for
   OpenRouter.
9. **Model and voice discovery.** `GET /api/v1/voice/models?kind=stt|tts`
   merges Gemini's curated audio rows with OpenRouter's public audio catalogs;
   the provider-specific `/api/v1/voice/openrouter/models` route remains
   available. The agent editor renders model, voice, and playable-format
   selects using the same `{ id, label }` shape for every provider. Models that
   report only raw PCM are hidden because the chat client cannot play them;
   saved/custom values stay selectable.

## Consequences

- Good, because voice input and output are independently selectable and
  OpenRouter audio reuses the existing integration credential and redaction
  boundary.
- Good, because engine implementations are registered in one place; routes,
  tools, and UI do not grow provider-specific branches.
- Good, because existing agents keep their behavior through the legacy fallback
  and additive defaults.
- Bad, because the agent config gains four columns and a migration; the upsert
  path must include every column or `INSERT OR REPLACE` resets them.
- Bad, because OpenRouter voices and instructions vary by model; the editor
  discovers model/voice values, but instruction support still varies by model.
- Neutral, because browser synthesis remains client-only and cannot be used
  server-side by `generate_voice`.

## Considered Options

1. **Keep deriving TTS from the STT engine.** Smallest change, but it couples
   input and output and cannot combine DeepSeek/OpenRouter chat with a different
   TTS engine. Rejected.
2. **Single toggle: Gemini vs OpenRouter TTS.** Simpler, but loses the browser
   implementation and makes the engine choice an implicit mode. Rejected.
3. **Explicit engine with a registry (chosen).** More schema/UI work, but it
   matches the one-interface/multiple-implementations requirement and keeps
   browser as a first-class implementation.

## More Information

- OpenRouter STT/TTS documentation: <https://openrouter.ai/docs/guides/overview/multimodal/overview>
- Voice module guide: [lib/voice/Agent.md](../../lib/voice/Agent.md)
- API routes: [app/api/Agent.md](../../app/api/Agent.md)
