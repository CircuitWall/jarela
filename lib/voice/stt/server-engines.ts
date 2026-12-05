// Server-only STT registry. Routes and tools resolve an engine id here instead
// of branching on providers; browser recognition is client-only and has no
// entry.
import { geminiStt } from "@/lib/voice/gemini";
import { openrouterStt } from "@/lib/voice/openrouter/stt";
import { whisperTranscribe } from "@/lib/voice/whisper";
import type { SttEngine } from "./types";

export type ServerSttEngineId = Exclude<SttEngine, "browser">;

export interface SttRequest {
  audio: Buffer;
  mimeType: string;
  model: string;
  language?: string;
  apiKey: string;
}

export interface SttResult {
  text: string;
}

export interface ServerSttEngine {
  acceptedMimeTypes: ReadonlySet<string>;
  transcribe(req: SttRequest): Promise<SttResult>;
}

// Compressed recording formats accepted by Gemini and OpenRouter. Whisper runs
// on decoded PCM, so it only accepts WAV.
const COMPRESSED_MIME_TYPES: ReadonlySet<string> = new Set([
  "audio/webm", "audio/ogg", "audio/wav", "audio/x-wav", "audio/mpeg",
  "audio/mp3", "audio/mp4", "audio/m4a", "audio/x-m4a", "audio/aac",
  "audio/flac",
]);
const WHISPER_MIME_TYPES: ReadonlySet<string> = new Set(["audio/wav", "audio/x-wav"]);

export const SERVER_STT_ENGINES: Record<ServerSttEngineId, ServerSttEngine> = {
  gemini: {
    acceptedMimeTypes: COMPRESSED_MIME_TYPES,
    transcribe: ({ apiKey, model, audio, mimeType }) =>
      geminiStt({ apiKey, model, audio, mimeType }),
  },
  openrouter: {
    acceptedMimeTypes: COMPRESSED_MIME_TYPES,
    transcribe: ({ apiKey, model, audio, mimeType, language }) =>
      openrouterStt({ apiKey, model, audio, mimeType, language }),
  },
  whisper: {
    acceptedMimeTypes: WHISPER_MIME_TYPES,
    async transcribe({ audio, language }) {
      return { text: await whisperTranscribe({ wav: audio, language }) };
    },
  },
};
