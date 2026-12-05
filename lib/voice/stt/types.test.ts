import { describe, expect, it } from "vitest";
import {
  DEFAULT_STT_ENGINE,
  STT_ENGINE_INFO,
  STT_ENGINES,
  isSttEngine,
  normalizeSttEngine,
  sttEngineLabel,
} from "./types";

describe("stt engine vocabulary", () => {
  it("keeps gemini as the default so stored agents behave as before", () => {
    expect(DEFAULT_STT_ENGINE).toBe("gemini");
    expect(normalizeSttEngine(undefined)).toBe("gemini");
    expect(normalizeSttEngine(null)).toBe("gemini");
    expect(normalizeSttEngine("")).toBe("gemini");
    expect(normalizeSttEngine("sphinx")).toBe("gemini");
    expect(normalizeSttEngine(7)).toBe("gemini");
  });

  it("accepts every declared engine", () => {
    for (const engine of STT_ENGINES) {
      expect(isSttEngine(engine)).toBe(true);
      expect(normalizeSttEngine(engine)).toBe(engine);
      expect(sttEngineLabel(engine)).toBe(STT_ENGINE_INFO[engine].label);
      expect(sttEngineLabel(engine).length).toBeGreaterThan(0);
    }
  });

  it("rejects lookalike values", () => {
    expect(isSttEngine("Browser")).toBe(false);
    expect(isSttEngine("whisper ")).toBe(false);
  });

  it("describes every engine for client pickers", () => {
    expect(STT_ENGINES).toEqual(["gemini", "browser", "whisper", "openrouter"]);
    expect(STT_ENGINE_INFO).toEqual({
      gemini: { label: "Gemini transcription", kind: "server", defaultModel: "gemini-2.5-flash" },
      browser: { label: "Browser speech recognition", kind: "browser" },
      whisper: { label: "Whisper tiny (local)", kind: "server" },
      openrouter: { label: "OpenRouter transcription", kind: "server", defaultModel: "openai/whisper-1" },
    });
  });

  it("documents the downgrade for engine ids from newer builds", () => {
    // OpenRouter ships after Gemini: older builds normalize it to Gemini rather
    // than failing; changing that needs a migration plan.
    expect(normalizeSttEngine("openrouter")).toBe("openrouter");
    expect(normalizeSttEngine("future-engine")).toBe("gemini");
  });
});
