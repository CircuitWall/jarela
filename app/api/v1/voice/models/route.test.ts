import { afterEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { GET } from "./route";

const route = (query: string) => new NextRequest(`http://localhost/api/v1/voice/models?${query}`);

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

describe("unified voice capability catalog", () => {
  it("merges Gemini STT models with OpenRouter transcription models", async () => {
    const fetchMock = vi.fn(async () => jsonResponse({
      data: [{ id: "openai/whisper-1", name: "OpenAI: Whisper 1" }],
    }));
    vi.stubGlobal("fetch", fetchMock);

    const res = await GET(route("kind=stt&fresh=1"));

    expect(res.status).toBe(200);
    const body = await res.json() as { models: Array<{ provider: string; id: string; formats: string[] }> };
    expect(body.models.map((model) => `${model.provider}:${model.id}`)).toEqual([
      "gemini:gemini-2.5-flash",
      "gemini:gemini-2.5-pro",
      "openrouter:openai/whisper-1",
    ]);
    expect(body.models.every((model) => model.formats.length === 0)).toBe(true);
  });

  it("merges Gemini TTS models with OpenRouter speech models and shared voices/formats", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => jsonResponse({
      data: [{
        id: "google/gemini-2.5-flash-tts",
        name: "Google: Gemini 2.5 Flash TTS",
        endpoints: [{
          output_modalities: [{
            type: "speech",
            supported_parameters: {
              voice: { values: ["Kore", "Puck"] },
              response_format: { values: ["pcm", "wav"] },
            },
          }],
        }],
      }],
    })));

    const res = await GET(route("kind=tts&fresh=1"));

    expect(res.status).toBe(200);
    const body = await res.json() as {
      models: Array<{ provider: string; id: string; voices: Array<{ id: string }>; formats: string[] }>;
    };
    expect(body.models.map((model) => `${model.provider}:${model.id}`)).toEqual([
      "gemini:gemini-2.5-flash-preview-tts",
      "gemini:gemini-2.5-pro-preview-tts",
      "openrouter:google/gemini-2.5-flash-tts",
    ]);
    const gemini = body.models.find((model) => model.provider === "gemini");
    expect(gemini?.voices.length).toBeGreaterThan(0);
    expect(gemini?.formats).toEqual(["wav"]);
    expect(body.models.find((model) => model.provider === "openrouter")).toMatchObject({
      voices: [{ id: "Kore" }, { id: "Puck" }],
      formats: ["wav"],
    });
  });

  it("keeps Gemini models when the OpenRouter catalog fails", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("down", { status: 503 })));

    const res = await GET(route("kind=stt&fresh=1"));

    expect(res.status).toBe(200);
    const body = await res.json() as { models: Array<{ provider: string }>; error?: string };
    expect(body.models.every((model) => model.provider === "gemini")).toBe(true);
    expect(body.error).toBe("OpenRouter audio catalog 503");
  });

  it("rejects an unknown kind", async () => {
    const res = await GET(route("kind=image"));
    expect(res.status).toBe(400);
  });
});
