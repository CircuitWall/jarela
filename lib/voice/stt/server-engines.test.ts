import { beforeEach, describe, expect, it, vi } from "vitest";

const delegates = vi.hoisted(() => ({
  geminiStt: vi.fn(),
  openrouterStt: vi.fn(),
  whisperTranscribe: vi.fn(),
}));

vi.mock("@/lib/voice/gemini", () => ({ geminiStt: delegates.geminiStt }));
vi.mock("@/lib/voice/openrouter/stt", () => ({ openrouterStt: delegates.openrouterStt }));
vi.mock("@/lib/voice/whisper", () => ({ whisperTranscribe: delegates.whisperTranscribe }));

import { SERVER_STT_ENGINES } from "./server-engines";

const audio = Buffer.from("recorded-audio");

const COMPRESSED_MIME_TYPES = [
  "audio/webm", "audio/ogg", "audio/wav", "audio/x-wav", "audio/mpeg",
  "audio/mp3", "audio/mp4", "audio/m4a", "audio/x-m4a", "audio/aac",
  "audio/flac",
];

beforeEach(() => {
  delegates.geminiStt.mockReset();
  delegates.openrouterStt.mockReset();
  delegates.whisperTranscribe.mockReset();
});

describe("server STT registry", () => {
  it("registers the server engines and excludes browser", () => {
    expect(Object.keys(SERVER_STT_ENGINES).sort()).toEqual(["gemini", "openrouter", "whisper"]);
  });

  it("accepts the compressed recording formats for gemini and openrouter", () => {
    for (const mime of COMPRESSED_MIME_TYPES) {
      expect(SERVER_STT_ENGINES.gemini.acceptedMimeTypes.has(mime)).toBe(true);
      expect(SERVER_STT_ENGINES.openrouter.acceptedMimeTypes.has(mime)).toBe(true);
    }
  });

  it("restricts whisper to WAV", () => {
    expect([...SERVER_STT_ENGINES.whisper.acceptedMimeTypes]).toEqual(["audio/wav", "audio/x-wav"]);
    expect(SERVER_STT_ENGINES.whisper.acceptedMimeTypes.has("audio/webm")).toBe(false);
  });

  it("delegates gemini requests with the resolved model", async () => {
    delegates.geminiStt.mockResolvedValue({ text: "gemini text" });
    await expect(SERVER_STT_ENGINES.gemini.transcribe({
      audio,
      mimeType: "audio/webm",
      model: "gemini-2.5-flash",
      apiKey: "google-key",
    })).resolves.toEqual({ text: "gemini text" });
    expect(delegates.geminiStt).toHaveBeenCalledWith({
      apiKey: "google-key",
      model: "gemini-2.5-flash",
      audio,
      mimeType: "audio/webm",
    });
  });

  it("delegates openrouter requests including the optional language", async () => {
    delegates.openrouterStt.mockResolvedValue({ text: "openrouter text" });
    await expect(SERVER_STT_ENGINES.openrouter.transcribe({
      audio,
      mimeType: "audio/ogg",
      model: "openai/whisper-1",
      language: "zh",
      apiKey: "openrouter-key",
    })).resolves.toEqual({ text: "openrouter text" });
    expect(delegates.openrouterStt).toHaveBeenCalledWith({
      apiKey: "openrouter-key",
      model: "openai/whisper-1",
      audio,
      mimeType: "audio/ogg",
      language: "zh",
    });
  });

  it("delegates whisper requests to the local model and wraps its text", async () => {
    delegates.whisperTranscribe.mockResolvedValue("local text");
    await expect(SERVER_STT_ENGINES.whisper.transcribe({
      audio,
      mimeType: "audio/wav",
      model: "",
      apiKey: "",
      language: "en",
    })).resolves.toEqual({ text: "local text" });
    expect(delegates.whisperTranscribe).toHaveBeenCalledWith({ wav: audio, language: "en" });
  });
});
