---
description: "Use when: implementing, fixing, or testing speech-to-text and text-to-speech engines, voice routing, agent voice settings, or audio format handling in lib/voice/"
tools: [read, edit, search, execute]
reasoning-effort: high
---

# Voice Agent

Scope: `lib/voice/` — speech-to-text engines, text-to-speech engines, browser
voice helpers, audio format conversion, and the shared prosody/text cleanup
used by chat playback. Agent voice settings live in the stores guide; the HTTP
routes live in the API guide.

Follow [AGENTS.md](../../AGENTS.md), the [API guide](../../app/api/Agent.md),
the [stores guide](../stores/Agent.md), and the [tools guide](../tools/Agent.md).
Provider adapters stay in [lib/providers](../providers/Agent.md); voice engines
consume the same credential resolver but are not chat providers.

## Contracts and patterns

### 1. One engine contract, multiple implementations

Engine ids and client-safe metadata live in
[stt/types.ts](./stt/types.ts) and [tts/engine.ts](./tts/engine.ts). Server
implementations live in [stt/server-engines.ts](./stt/server-engines.ts) and
[tts/server-engines.ts](./tts/server-engines.ts). Browser speech recognition
and device speech synthesis remain client-only implementations in
[stt/browser.ts](./stt/browser.ts) and [tts/browser.ts](./tts/browser.ts).

Routes look up the engine by id and call the same `transcribe()` /
`synthesize()` shape. Do not grow provider-specific conditionals in routes,
hooks, or components; add an implementation and register it.

### 2. STT dispatch

`STT_ENGINES` is `gemini`, `openrouter`, `whisper`, `browser`. The route rejects
`browser` server-side. Gemini and OpenRouter accept the compressed recording
formats; Whisper accepts only 16 kHz mono WAV and owns the blob conversion.
OpenRouter posts multipart `file` + `model` (+ optional `language`) to
`/api/v1/audio/transcriptions`; it must not inherit Whisper's WAV rule. A
missing OpenRouter key is a user-actionable 400; provider/network failures are
502; a downloading Whisper model stays a transient 409.

`normalizeSttEngine` maps unknown persisted values to `gemini` for backward
compatibility. Do not change that downgrade without a migration plan; older
builds reading a newer engine id will use Gemini.

### 3. TTS dispatch and formats

TTS is an explicit per-agent choice (`gemini`, `openrouter`, `browser`), not a
value inferred from the STT engine. When the stored value is absent, fall back
to the legacy inference for compatibility. Gemini returns WAV audio; OpenRouter
returns MPEG or WAV audio; raw PCM is not playable by the client and must be
wrapped or rejected. The route returns the upstream content type and byte
length, and the client buffers the body into an `<audio>` element, so both MP3
and WAV work. If a discovered OpenRouter speech model rejects the requested
container, the adapter retries once with the other playable container; the
engine's declared default is WAV because the default speech model advertises
PCM/WAV rather than MP3.

Browser synthesis is client-only. If the device cannot synthesize, the client
keeps the existing Gemini server fallback rather than failing the reply.

### 4. Credentials and redaction

Resolve OpenRouter credentials through
[resolveProviderApiKey](../providers/credentials.ts) (`params` → integration
row → `OPENROUTER_API_KEY`); resolve Google credentials through
[google-api.ts](../utils/google-api.ts). Never send a key to the browser.
Apply `maskOutboundText(..., { speakable: true })` before any TTS text leaves
the process; STT audio cannot be text-masked. Errors carry status/actionable
copy only, never provider bodies, keys, or raw audio.

### 5. Agent settings

Voice fields are additive agent-config columns. `voice_model` / `voice_name` /
`voice_stt_model` remain Gemini-specific because `generate_voice` and the
Gemini branches use them. OpenRouter uses its own
`voice_openrouter_stt_model`, `voice_openrouter_tts_model`,
`voice_openrouter_voice`, and `voice_tts_format` fields. Update the row type,
upsert input, defaults, serializer, payload passthrough, and editor together;
the upsert row literal must include every column or `INSERT OR REPLACE` will
reset it.

### 6. generate_voice

The tool uses the agent's model-based TTS engine through the server registry.
Browser falls back to Gemini. Multi-speaker input is Gemini-only; OpenRouter
gets a clear unsupported error rather than silently dropping speakers. Write
the file with the extension implied by the returned MIME type and keep the
files route's MIME map in sync.

### 7. Model discovery

The agent editor loads `/api/v1/voice/models?kind=stt|tts`
([route](../../app/api/v1/voice/models/route.ts)), which merges Gemini's
curated TTS/STT rows with OpenRouter's public audio catalogs from
[audio-catalog.ts](./openrouter/audio-catalog.ts). The provider-specific
`/api/v1/voice/openrouter/models` route remains for provider-only consumers.
Both use the same `{ id, label, voices, formats }` row shape as the Gemini
constants. Speech models that report only raw PCM are hidden; saved/custom
values remain selectable. Keep discovery calls in the typed client, not in
components.

## Anti-patterns

- **Reusing Gemini model/voice fields for OpenRouter.** They feed
  `generate_voice` and the Gemini route; switching engines would send a Gemini
  id to the wrong API.
- **Deriving TTS from the STT engine permanently.** It couples input and output
  and makes OpenRouter STT silently select Gemini TTS. Use the explicit field
  with legacy fallback only.
- **Sending raw PCM to the client.** `<audio>` cannot play it; wrap at the
  provider's sample rate or reject it.
- **Prepending a Gemini style prompt to an OpenAI-compatible speech request.**
  It is spoken literally. Map style to a supported field or ignore it.
- **Streaming keys or provider error bodies to the client.** Resolve
  credentials server-side and sanitize errors.
- **Changing `normalizeSttEngine`'s unknown-value fallback without a migration.**
  It protects older builds.

## File map

| Concern | Files |
| --- | --- |
| STT ids, descriptors, dispatch | [stt/types.ts](./stt/types.ts), [stt/server-engines.ts](./stt/server-engines.ts), [stt/browser.ts](./stt/browser.ts) |
| TTS ids, resolution, dispatch | [tts/engine.ts](./tts/engine.ts), [tts/server-engines.ts](./tts/server-engines.ts), [tts/browser.ts](./tts/browser.ts) |
| OpenRouter audio clients | [openrouter/stt.ts](./openrouter/stt.ts), [openrouter/tts.ts](./openrouter/tts.ts) |
| Gemini voice calls | [gemini.ts](./gemini.ts), [wav.ts](./wav.ts) |
| Browser voices and prosody | [tts/browser-voice.ts](./tts/browser-voice.ts), [tts/prosody.ts](./tts/prosody.ts), [tone.ts](./tone.ts) |
| Tests | [stt/types.test.ts](./stt/types.test.ts), [tts/engine.test.ts](./tts/engine.test.ts), [openrouter/stt.test.ts](./openrouter/stt.test.ts), [openrouter/tts.test.ts](./openrouter/tts.test.ts) |

## Testing requirements

- Run `npx vitest run lib/voice --pool=vmForks`, the voice route tests, and
  `npx tsc --noEmit`.
- Cover engine normalization, explicit TTS selection with legacy fallback,
  multipart STT request shape, missing keys, auth/rate-limit/transient failures,
  MIME rejection, and audio format/headers.
- Mock `fetch`; never call a live audio provider in unit tests.
- Keep browser helpers client-only; do not import stores or server modules in
  client-imported files.

## Review checks

- [ ] Root workflow followed: tier classified from every module touched, chief-of-staff workflow used when two or more modules change, and each `npm run check:impact` follow-up done or recorded (see Module review and feature contracts in AGENTS.md).
- [ ] Engine ids resolve through the client-safe descriptor and server registry; no route-local provider branching.
- [ ] STT MIME rules match the engine (Whisper WAV-only; Gemini/OpenRouter compressed).
- [ ] TTS returns a playable content type, and raw PCM is wrapped or rejected.
- [ ] Credentials resolve server-side in params → integration → env order; no key reaches the browser.
- [ ] `maskOutboundText(..., { speakable: true })` runs before TTS text leaves the process.
- [ ] Gemini-only fields are not reused for OpenRouter; new columns are in the upsert row literal.
- [ ] `generate_voice` uses the server TTS registry and handles browser/multi-speaker cases explicitly.
- [ ] Focused tests, `npx tsc --noEmit`, and `npm run lint` pass.
