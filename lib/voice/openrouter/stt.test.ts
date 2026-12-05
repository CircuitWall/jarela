import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  timeoutSignal: vi.fn(() => new AbortController().signal),
}));

vi.mock("@/lib/env/config", () => ({ getConfig: () => ({ voiceTimeoutMs: 12_345 }) }));
vi.mock("@/lib/utils/google-api", () => ({ timeoutSignal: mocks.timeoutSignal }));

import { openrouterStt } from "./stt";

const API_KEY = "or-test-key-not-real";
const ENDPOINT = "https://openrouter.ai/api/v1/audio/transcriptions";
const AUDIO = Buffer.from("compressed-audio");

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function stubFetch(response: Response) {
  const fetchMock = vi.fn(async () => response);
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

function options(overrides: Partial<Parameters<typeof openrouterStt>[0]> = {}) {
  return {
    apiKey: API_KEY,
    audio: AUDIO,
    mimeType: "audio/webm",
    model: "openai/whisper-1",
    ...overrides,
  };
}

function request(fetchMock: ReturnType<typeof stubFetch>): [string, RequestInit] {
  return fetchMock.mock.calls[0] as unknown as [string, RequestInit];
}

beforeEach(() => {
  mocks.timeoutSignal.mockClear();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("openrouterStt", () => {
  it("posts multipart audio, model, and language with bearer auth", async () => {
    const fetchMock = stubFetch(jsonResponse({ text: "  hello world  " }));

    await expect(openrouterStt(options({ language: "en" }))).resolves.toEqual({ text: "hello world" });

    const [url, init] = request(fetchMock);
    expect(url).toBe(ENDPOINT);
    expect(init.method).toBe("POST");
    expect(init.headers).toEqual({ Authorization: `Bearer ${API_KEY}` });
    expect(init.signal).toBeInstanceOf(AbortSignal);
    expect(mocks.timeoutSignal).toHaveBeenCalledWith(12_345);

    const form = init.body as FormData;
    expect(form.get("model")).toBe("openai/whisper-1");
    expect(form.get("language")).toBe("en");
    const file = form.get("file") as File;
    expect(file.name).toBe("voice.webm");
    expect(file.type).toBe("audio/webm");
    expect(Buffer.from(await file.arrayBuffer()).toString()).toBe("compressed-audio");
  });

  it("omits language when it is absent or blank", async () => {
    const fetchMock = stubFetch(jsonResponse({ text: "ok" }));
    await openrouterStt(options({ language: "   " }));
    const form = request(fetchMock)[1].body as FormData;
    expect(form.get("language")).toBeNull();
  });

  it.each([
    ["audio/webm", "webm"],
    ["audio/ogg", "ogg"],
    ["audio/wav", "wav"],
    ["audio/x-wav", "wav"],
    ["audio/mpeg", "mp3"],
    ["audio/mp3", "mp3"],
    ["audio/mp4", "mp4"],
    ["audio/m4a", "m4a"],
    ["audio/x-m4a", "m4a"],
    ["audio/aac", "aac"],
    ["audio/flac", "flac"],
  ])("names the upload after the MIME type: %s -> voice.%s", async (mimeType, extension) => {
    const fetchMock = stubFetch(jsonResponse({ text: "ok" }));
    await openrouterStt(options({ mimeType }));
    const file = (request(fetchMock)[1].body as FormData).get("file") as File;
    expect(file.name).toBe(`voice.${extension}`);
    expect(file.type).toBe(mimeType);
  });

  it("strips codec parameters from the MIME type", async () => {
    const fetchMock = stubFetch(jsonResponse({ text: "ok" }));
    await openrouterStt(options({ mimeType: "audio/webm;codecs=opus" }));
    const file = (request(fetchMock)[1].body as FormData).get("file") as File;
    expect(file.name).toBe("voice.webm");
    expect(file.type).toBe("audio/webm");
  });

  it("rejects an audio type it cannot name before calling the provider", async () => {
    const fetchMock = stubFetch(jsonResponse({ text: "ok" }));
    await expect(openrouterStt(options({ mimeType: "audio/opus" }))).rejects.toThrow(/does not support audio type/);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each([{}, { text: "" }, { text: "   " }, { text: 42 }])(
    "rejects a response without usable text: %o",
    async (body) => {
      stubFetch(jsonResponse(body));
      await expect(openrouterStt(options())).rejects.toThrow(/no transcript/);
    },
  );

  it("rejects an invalid success body", async () => {
    stubFetch(new Response("not json", { status: 200, headers: { "content-type": "text/plain" } }));
    await expect(openrouterStt(options())).rejects.toThrow(/invalid response/);
  });

  it.each([401, 429, 500])("sanitizes a %i provider failure", async (status) => {
    stubFetch(jsonResponse({ error: { message: `upstream rejected ${API_KEY}` } }, status));

    const error = await openrouterStt(options()).catch((err: unknown) => err);

    expect(error).toBeInstanceOf(Error);
    const message = (error as Error).message;
    expect(message).toContain(String(status));
    expect(message).not.toContain(API_KEY);
    expect(message).toContain("[redacted]");
  });

  it("does not echo a JSON body that has no message", async () => {
    stubFetch(jsonResponse({ error: { code: "invalid" }, echo: API_KEY }, 500));

    const error = await openrouterStt(options()).catch((err: unknown) => err);

    expect((error as Error).message).toBe("OpenRouter STT 500: request failed");
  });
});
