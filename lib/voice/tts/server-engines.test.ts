import { beforeEach, describe, expect, it, vi } from "vitest";

const delegates = vi.hoisted(() => ({
  geminiTts: vi.fn(),
  openrouterTts: vi.fn(),
}));

vi.mock("@/lib/voice/gemini", () => ({ geminiTts: delegates.geminiTts }));
vi.mock("@/lib/voice/openrouter/tts", () => ({ openrouterTts: delegates.openrouterTts }));

import { SERVER_TTS_ENGINES } from "./server-engines";

beforeEach(() => {
  delegates.geminiTts.mockReset();
  delegates.openrouterTts.mockReset();
});

describe("server TTS registry", () => {
  it("registers the server engines and excludes browser", () => {
    expect(Object.keys(SERVER_TTS_ENGINES).sort()).toEqual(["gemini", "openrouter"]);
  });

  it("delegates gemini synthesis and always returns WAV, ignoring the format", async () => {
    const wav = Buffer.from("wav-bytes");
    delegates.geminiTts.mockResolvedValue({ wav, mime: "audio/wav" });
    const result = await SERVER_TTS_ENGINES.gemini.synthesize({
      text: "Hello",
      style: "warm",
      model: "gemini-2.5-flash-preview-tts",
      voice: "Kore",
      format: "mp3",
      apiKey: "google-key",
    });
    expect(result).toEqual({ audio: wav, mime: "audio/wav" });
    expect(delegates.geminiTts).toHaveBeenCalledWith({
      apiKey: "google-key",
      model: "gemini-2.5-flash-preview-tts",
      voiceName: "Kore",
      text: "Hello",
      style: "warm",
    });
  });

  it("delegates openrouter synthesis with the requested format", async () => {
    const audio = Buffer.from("mp3-bytes");
    delegates.openrouterTts.mockResolvedValue({ audio, mime: "audio/mpeg" });
    const result = await SERVER_TTS_ENGINES.openrouter.synthesize({
      text: "Hello",
      style: "warm",
      model: "google/gemini-2.5-flash-tts",
      voice: "Kore",
      format: "mp3",
      apiKey: "openrouter-key",
    });
    expect(result).toEqual({ audio, mime: "audio/mpeg" });
    expect(delegates.openrouterTts).toHaveBeenCalledWith({
      apiKey: "openrouter-key",
      text: "Hello",
      style: "warm",
      model: "google/gemini-2.5-flash-tts",
      voice: "Kore",
      format: "mp3",
    });
  });
});
