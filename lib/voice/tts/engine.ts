// Client-safe TTS vocabulary: engine ids, display metadata, and the explicit
// engine resolver. Server implementations live in server-engines.ts; browser
// synthesis lives in browser.ts. Keep this file free of stores and
// server-only imports.
import type { SttEngine } from "@/lib/voice/stt/types";

export const TTS_ENGINES = ["gemini", "openrouter", "browser"] as const;

export type TtsEngine = (typeof TTS_ENGINES)[number];

export type VoiceTtsFormat = "mp3" | "wav";

export type TtsEngineKind = "server" | "browser";

export interface TtsEngineInfo {
  label: string;
  kind: TtsEngineKind;
  defaultModel?: string;
  defaultVoice?: string;
  defaultFormat?: VoiceTtsFormat;
}

export const TTS_ENGINE_INFO: Record<TtsEngine, TtsEngineInfo> = {
  gemini: {
    label: "Gemini TTS",
    kind: "server",
    defaultModel: "gemini-2.5-flash-preview-tts",
    defaultVoice: "Kore",
    defaultFormat: "wav",
  },
  openrouter: {
    label: "OpenRouter TTS",
    kind: "server",
    defaultModel: "google/gemini-2.5-flash-tts",
    defaultVoice: "Kore",
    // The default OpenRouter speech model advertises pcm/wav, not mp3. The
    // adapter retries the other playable format on a format rejection, but the
    // declared default should match the working pair.
    defaultFormat: "wav",
  },
  browser: { label: "Browser voices", kind: "browser" },
};

/** Existing consumers used this name for the reply engine union. */
export type ReplyTtsEngine = TtsEngine;

export const DEFAULT_TTS_ENGINE: TtsEngine = "gemini";
export const DEFAULT_TTS_FORMAT: VoiceTtsFormat = "mp3";

export function isTtsEngine(value: unknown): value is TtsEngine {
  return typeof value === "string" && (TTS_ENGINES as readonly string[]).includes(value);
}

/** Unknown values fall back to Gemini, the pre-OpenRouter behavior. */
export function normalizeTtsEngine(value: unknown): TtsEngine {
  return isTtsEngine(value) ? value : DEFAULT_TTS_ENGINE;
}

/** Unknown formats fall back to mp3; raw PCM is never a valid client format. */
export function normalizeTtsFormat(value: unknown): VoiceTtsFormat {
  return value === "mp3" || value === "wav" ? value : DEFAULT_TTS_FORMAT;
}

/**
 * Explicit per-agent TTS engine wins. When it is absent or invalid, keep the
 * legacy inference from the STT engine: browser and Whisper input speak with
 * browser voices, everything else (including OpenRouter STT) uses Gemini.
 */
export function resolveReplyTtsEngine(
  sttEngine: SttEngine | null | undefined,
  explicit?: unknown,
): TtsEngine {
  if (isTtsEngine(explicit)) return explicit;
  return sttEngine === "browser" || sttEngine === "whisper" ? "browser" : "gemini";
}
