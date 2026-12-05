import { afterEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { GET } from "./route";

const route = (query: string) =>
  new NextRequest(`http://localhost/api/v1/voice/openrouter/models?${query}`);

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("OpenRouter audio model catalog", () => {
  it("maps transcription models into the shared voice option shape", async () => {
    const fetchMock = vi.fn(async () => jsonResponse({
      data: [{ id: "openai/whisper-1", name: "OpenAI: Whisper 1" }],
    }));
    vi.stubGlobal("fetch", fetchMock);

    const res = await GET(route("kind=transcriptions&fresh=1"));

    expect(res.status).toBe(200);
    expect(String(fetchMock.mock.calls[0][0])).toBe("https://openrouter.ai/api/v1/audio/transcriptions/models");
    await expect(res.json()).resolves.toEqual({
      models: [{ id: "openai/whisper-1", label: "OpenAI: Whisper 1", voices: [], formats: [] }],
    });
  });

  it("maps speech models with voices and playable formats, hiding pcm-only models", async () => {
    const fetchMock = vi.fn(async () => jsonResponse({
      data: [
        {
          id: "google/gemini-2.5-flash-tts",
          name: "Google: Gemini 2.5 Flash TTS",
          endpoints: [{
            output_modalities: [{
              type: "speech",
              supported_parameters: {
                voice: { type: "enum", values: ["Kore", "Puck"] },
                response_format: { type: "enum", values: ["pcm", "wav"] },
              },
            }],
          }],
        },
        {
          id: "heygen/heygen-voice-1-turbo:free",
          name: "HeyGen: Voice 1 Turbo (free)",
          endpoints: [{
            output_modalities: [{
              type: "speech",
              supported_parameters: { response_format: { type: "enum", values: ["pcm"] } },
            }],
          }],
        },
        {
          id: "fish-audio/s3-pro:free",
          name: "Fish Audio: S3 Pro (free)",
          supported_voices: ["reference-a", "reference-b"],
        },
      ],
    }));
    vi.stubGlobal("fetch", fetchMock);

    const res = await GET(route("kind=speech&fresh=1"));

    expect(res.status).toBe(200);
    expect(String(fetchMock.mock.calls[0][0])).toBe("https://openrouter.ai/api/v1/audio/speech/models");
    const body = await res.json() as { models: Array<{ id: string; voices: Array<{ id: string }>; formats: string[] }> };
    expect(body.models.map((model) => model.id)).toEqual([
      "fish-audio/s3-pro:free",
      "google/gemini-2.5-flash-tts",
    ]);
    expect(body.models.find((model) => model.id === "google/gemini-2.5-flash-tts")).toMatchObject({
      voices: [{ id: "Kore", label: "Kore" }, { id: "Puck", label: "Puck" }],
      formats: ["wav"],
    });
    expect(body.models.find((model) => model.id === "fish-audio/s3-pro:free")?.voices.map((voice) => voice.id))
      .toEqual(["reference-a", "reference-b"]);
  });

  it("rejects an unknown kind without calling OpenRouter", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    const res = await GET(route("kind=images"));

    expect(res.status).toBe(400);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("returns a sanitized 502 when the catalog request fails", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("nope", { status: 503 })));

    const res = await GET(route("kind=speech&fresh=1"));

    expect(res.status).toBe(502);
    await expect(res.json()).resolves.toEqual({ error: "OpenRouter audio catalog 503" });
  });
});
