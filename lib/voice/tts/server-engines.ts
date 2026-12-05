// Server-only TTS registry. Browser voices are client-only, so there is no
// "browser" entry: server callers (routes, tools) must fall back to Gemini when
// the selected engine is browser.
import { geminiTts } from "@/lib/voice/gemini";
import { openrouterTts } from "@/lib/voice/openrouter/tts";
import type { TtsEngine, VoiceTtsFormat } from "@/lib/voice/tts/engine";

export type ServerTtsEngineId = Exclude<TtsEngine, "browser">;

export interface TtsRequest {
  text: string;
  style?: string;
  model: string;
  voice: string;
  format: VoiceTtsFormat;
  apiKey: string;
  /** Gemini-only dialogue turns; OpenRouter implementations reject them. */
  speakers?: Array<{ name: string; voice: string }>;
}

export interface TtsResult {
  audio: Buffer;
  mime: string;
}

export interface ServerTtsEngine {
  synthesize(req: TtsRequest): Promise<TtsResult>;
}

export const SERVER_TTS_ENGINES: Record<ServerTtsEngineId, ServerTtsEngine> = {
  gemini: {
    async synthesize(req) {
      const { wav } = await geminiTts({
        apiKey: req.apiKey,
        model: req.model,
        voiceName: req.voice,
        text: req.text,
        style: req.style,
        speakers: req.speakers?.length
          ? req.speakers.map((speaker) => ({ name: speaker.name, voiceName: speaker.voice }))
          : undefined,
      });
      // Gemini synthesis is always WAV; the requested format is ignored.
      return { audio: wav, mime: "audio/wav" };
    },
  },
  openrouter: {
    synthesize(req) {
      if (req.speakers?.length) {
        throw new Error("OpenRouter TTS does not support multi-speaker input; use Gemini TTS.");
      }
      return openrouterTts(req);
    },
  },
};
