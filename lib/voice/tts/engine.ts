import type { SttEngine } from "@/lib/voice/stt/types";

export type ReplyTtsEngine = "gemini" | "browser";

export function resolveReplyTtsEngine(sttEngine: SttEngine | null | undefined): ReplyTtsEngine {
  return sttEngine === "browser" || sttEngine === "whisper" ? "browser" : "gemini";
}

export function replyTtsEngineLabel(engine: ReplyTtsEngine): string {
  return engine === "browser" ? "Browser voices" : "Gemini TTS";
}
