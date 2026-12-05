// Client-safe STT vocabulary: engine ids and display metadata only. Server
// implementations live in server-engines.ts; browser recognition lives in
// browser.ts. Keep this file free of stores and server-only imports.
export const STT_ENGINES = ["gemini", "browser", "whisper", "openrouter"] as const;

export type SttEngine = (typeof STT_ENGINES)[number];

export type SttEngineKind = "server" | "browser";

export interface SttEngineInfo {
  label: string;
  kind: SttEngineKind;
  defaultModel?: string;
}

export const STT_ENGINE_INFO: Record<SttEngine, SttEngineInfo> = {
  gemini: { label: "Gemini transcription", kind: "server", defaultModel: "gemini-2.5-flash" },
  browser: { label: "Browser speech recognition", kind: "browser" },
  whisper: { label: "Whisper tiny (local)", kind: "server" },
  openrouter: { label: "OpenRouter transcription", kind: "server", defaultModel: "openai/whisper-1" },
};

export const WHISPER_SAMPLE_RATE = 16_000;

export const DEFAULT_STT_ENGINE: SttEngine = "gemini";

export function isSttEngine(value: unknown): value is SttEngine {
  return typeof value === "string" && (STT_ENGINES as readonly string[]).includes(value);
}

/**
 * Unknown values (including ids added by newer builds) downgrade to Gemini so
 * older builds keep working. Do not change this fallback without a migration
 * plan for agents persisted with a newer engine id.
 */
export function normalizeSttEngine(value: unknown): SttEngine {
  return isSttEngine(value) ? value : DEFAULT_STT_ENGINE;
}

export function sttEngineLabel(engine: SttEngine): string {
  return STT_ENGINE_INFO[engine].label;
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
