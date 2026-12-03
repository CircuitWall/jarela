export const STT_ENGINES = ["gemini", "browser", "whisper"] as const;

export type SttEngine = (typeof STT_ENGINES)[number];

export const WHISPER_SAMPLE_RATE = 16_000;

export const DEFAULT_STT_ENGINE: SttEngine = "gemini";

export function isSttEngine(value: unknown): value is SttEngine {
  return typeof value === "string" && (STT_ENGINES as readonly string[]).includes(value);
}

export function normalizeSttEngine(value: unknown): SttEngine {
  return isSttEngine(value) ? value : DEFAULT_STT_ENGINE;
}

export function sttEngineLabel(engine: SttEngine): string {
  if (engine === "browser") return "Browser speech recognition";
  if (engine === "whisper") return "Whisper tiny (local)";
  return "Gemini transcription";
}

export interface SttSession {
  readonly engine: SttEngine;
  stop(): Promise<string>;
  cancel(): void;
}

export interface SttStartOptions {
  lang?: string;
  onPartial?: (text: string) => void;
  onEnd?: (outcome: { text: string; error: string | null }) => void;
}
