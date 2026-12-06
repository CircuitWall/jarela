import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  timeoutSignal: vi.fn(() => new AbortController().signal),
  maskOutboundText: vi.fn((text: string) => text.split("top-secret").join("redacted")),
}));

vi.mock("@/lib/env/config", () => ({ getConfig: () => ({ voiceTimeoutMs: 9_000 }) }));
vi.mock("@/lib/utils/google-api", () => ({ timeoutSignal: mocks.timeoutSignal }));
vi.mock("@/lib/redaction/mask-provider", () => ({ maskOutboundText: mocks.maskOutboundText }));

import { openrouterTts } from "./tts";

const API_KEY = "or-tts-key-not-real";
const ENDPOINT = "https://openrouter.ai/api/v1/audio/speech";
const TEXT = "Say top-secret now";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function audioResponse(bytes: number[], contentType: string): Response {
  return new Response(new Uint8Array(bytes), {
    status: 200,
    headers: { "content-type": contentType },
  });
}

function stubFetch(response: Response) {
  const fetchMock = vi.fn(async () => response);
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

function options(overrides: Partial<Parameters<typeof openrouterTts>[0]> = {}) {
  return {
    apiKey: API_KEY,
    text: TEXT,
    style: "warmly",
    model: "google/gemini-2.5-flash-tts",
    voice: "Kore",
    format: "mp3" as const,
    ...overrides,
  };
}

function request(fetchMock: ReturnType<typeof stubFetch>): [string, RequestInit] {
  return fetchMock.mock.calls[0] as unknown as [string, RequestInit];
}

function body(fetchMock: ReturnType<typeof stubFetch>): Record<string, unknown> {
  return JSON.parse(request(fetchMock)[1].body as string) as Record<string, unknown>;
}

beforeEach(() => {
  mocks.timeoutSignal.mockClear();
  mocks.maskOutboundText.mockClear();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("openrouterTts", () => {
  it("masks the text and posts the speech request with bearer auth", async () => {
    const fetchMock = stubFetch(audioResponse([1, 2, 3], "audio/mpeg"));

    const result = await openrouterTts(options());

    expect(result.mime).toBe("audio/mpeg");
    expect([...result.audio]).toEqual([1, 2, 3]);
    expect(mocks.maskOutboundText).toHaveBeenCalledWith(TEXT, { speakable: true });

    const [url, init] = request(fetchMock);
    expect(url).toBe(ENDPOINT);
    expect(init.method).toBe("POST");
    expect(init.headers).toEqual({
      "Content-Type": "application/json",
      Authorization: `Bearer ${API_KEY}`,
    });
    expect(init.signal).toBeInstanceOf(AbortSignal);
    expect(mocks.timeoutSignal).toHaveBeenCalledWith(9_000);
    expect(body(fetchMock)).toEqual({
      model: "google/gemini-2.5-flash-tts",
      input: "Say redacted now",
      voice: "Kore",
      response_format: "mp3",
      instructions: "warmly",
    });
  });

  it("accepts a WAV response and strips codec parameters", async () => {
    const fetchMock = stubFetch(audioResponse([9], "audio/wav; codecs=1"));

    const result = await openrouterTts(options({ format: "wav", style: undefined }));

    expect(result.mime).toBe("audio/wav");
    expect([...result.audio]).toEqual([9]);
    const sent = body(fetchMock);
    expect(sent.response_format).toBe("wav");
    expect(sent).not.toHaveProperty("instructions");
  });

  it("masks the style before sending it as instructions", async () => {
    const fetchMock = stubFetch(audioResponse([1], "audio/mpeg"));

    await openrouterTts(options({ style: "top-secret warm" }));

    expect(body(fetchMock).instructions).toBe("redacted warm");
  });

  it("omits instructions for a blank style", async () => {
    const fetchMock = stubFetch(audioResponse([1], "audio/mpeg"));
    await openrouterTts(options({ style: "   " }));
    expect(body(fetchMock)).not.toHaveProperty("instructions");
  });

  it.each(["audio/pcm", "application/octet-stream", ""])(
    "rejects a non-playable response type: %s",
    async (contentType) => {
      stubFetch(audioResponse([1], contentType));
      await expect(openrouterTts(options())).rejects.toThrow(/unsupported audio type/);
    },
  );

  it("rejects an empty audio response", async () => {
    stubFetch(audioResponse([], "audio/mpeg"));
    await expect(openrouterTts(options())).rejects.toThrow(/no audio/);
  });

  it("retries with the other playable format when the model rejects the requested container", async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(jsonResponse({ error: { message: "response_format mp3 is not supported" } }, 400))
      .mockResolvedValueOnce(audioResponse([7], "audio/wav"));
    vi.stubGlobal("fetch", fetchMock);

    const result = await openrouterTts(options());

    expect(result.mime).toBe("audio/wav");
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(JSON.parse(fetchMock.mock.calls[0][1].body as string).response_format).toBe("mp3");
    expect(JSON.parse(fetchMock.mock.calls[1][1].body as string).response_format).toBe("wav");
  });

  it.each([401, 429, 500])("sanitizes a %i provider failure without the key or text", async (status) => {
    stubFetch(jsonResponse({ error: { message: `failed ${API_KEY} for ${TEXT}` } }, status));

    const error = await openrouterTts(options()).catch((err: unknown) => err);

    expect(error).toBeInstanceOf(Error);
    const message = (error as Error).message;
    expect(message).toContain(String(status));
    expect(message).not.toContain(API_KEY);
    expect(message).not.toContain("top-secret");
    expect(message).toContain("[redacted]");
  });

  it("does not echo a JSON body that has no message", async () => {
    stubFetch(jsonResponse({ error: { code: "invalid" }, echo: `${API_KEY} ${TEXT}` }, 429));

    const error = await openrouterTts(options()).catch((err: unknown) => err);

    expect((error as Error).message).toBe("OpenRouter TTS 429: request failed");
  });
});
