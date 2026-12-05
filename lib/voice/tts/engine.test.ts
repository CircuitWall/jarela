import { describe, expect, it } from "vitest";
import {
  DEFAULT_TTS_ENGINE,
  DEFAULT_TTS_FORMAT,
  TTS_ENGINE_INFO,
  TTS_ENGINES,
  isTtsEngine,
  normalizeTtsEngine,
  normalizeTtsFormat,
  replyTtsEngineLabel,
  resolveReplyTtsEngine,
} from "./engine";

describe("resolveReplyTtsEngine", () => {
  it("keeps Gemini TTS for Gemini input and the default", () => {
    expect(resolveReplyTtsEngine("gemini")).toBe("gemini");
    expect(resolveReplyTtsEngine(null)).toBe("gemini");
    expect(resolveReplyTtsEngine(undefined)).toBe("gemini");
  });

  it("uses browser voices for browser and Whisper input", () => {
    expect(resolveReplyTtsEngine("browser")).toBe("browser");
    // Whisper is recognition-only; it cannot synthesize.
    expect(resolveReplyTtsEngine("whisper")).toBe("browser");
  });

  it("keeps Gemini for OpenRouter input through the legacy inference", () => {
    expect(resolveReplyTtsEngine("openrouter")).toBe("gemini");
  });

  it("prefers an explicit valid TTS engine over the legacy inference", () => {
    expect(resolveReplyTtsEngine("gemini", "openrouter")).toBe("openrouter");
    expect(resolveReplyTtsEngine("whisper", "gemini")).toBe("gemini");
    expect(resolveReplyTtsEngine("browser", "browser")).toBe("browser");
    expect(resolveReplyTtsEngine(null, "openrouter")).toBe("openrouter");
  });

  it("ignores invalid explicit values and keeps the legacy inference", () => {
    expect(resolveReplyTtsEngine("gemini", "elevenlabs")).toBe("gemini");
    expect(resolveReplyTtsEngine("whisper", "")).toBe("browser");
    expect(resolveReplyTtsEngine("openrouter", null)).toBe("gemini");
    expect(resolveReplyTtsEngine("openrouter", 7)).toBe("gemini");
  });
});

describe("tts engine vocabulary", () => {
  it("declares the three engines with their defaults", () => {
    expect(TTS_ENGINES).toEqual(["gemini", "openrouter", "browser"]);
    expect(DEFAULT_TTS_ENGINE).toBe("gemini");
    expect(DEFAULT_TTS_FORMAT).toBe("mp3");
    expect(TTS_ENGINE_INFO).toEqual({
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
        defaultFormat: "mp3",
      },
      browser: { label: "Browser voices", kind: "browser" },
    });
  });

  it("validates and normalizes engine ids", () => {
    for (const engine of TTS_ENGINES) {
      expect(isTtsEngine(engine)).toBe(true);
      expect(normalizeTtsEngine(engine)).toBe(engine);
      expect(replyTtsEngineLabel(engine)).toBe(TTS_ENGINE_INFO[engine].label);
    }
    expect(isTtsEngine("Gemini")).toBe(false);
    expect(isTtsEngine(undefined)).toBe(false);
    expect(normalizeTtsEngine("elevenlabs")).toBe("gemini");
  });

  it("normalizes the output format to playable types only", () => {
    expect(normalizeTtsFormat("wav")).toBe("wav");
    expect(normalizeTtsFormat("mp3")).toBe("mp3");
    expect(normalizeTtsFormat("pcm")).toBe("mp3");
    expect(normalizeTtsFormat("WAV")).toBe("mp3");
    expect(normalizeTtsFormat(undefined)).toBe("mp3");
  });
});
