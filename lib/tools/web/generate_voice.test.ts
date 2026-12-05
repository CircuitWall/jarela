import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RunnableConfig } from "@langchain/core/runnables";

const mocks = vi.hoisted(() => ({
  googleKey: "google-key" as string | null,
  openrouterKey: "openrouter-key" as string | null,
  agent: null as Record<string, unknown> | null,
  writes: [] as Array<{ name: string; bytes: number }>,
  maskOutboundText: vi.fn((text: string) => text.split("sk-or-secret").join("redacted")),
}));

vi.mock("@/lib/stores/threads", () => ({
  getThread: (id: string) => (id === "thread-1" ? { agent_id: "agent-1" } : null),
}));
vi.mock("@/lib/stores/agent-configs", () => ({
  getAgentConfig: (id: string) => (id === "agent-1" ? mocks.agent : null),
}));
vi.mock("@/lib/providers/credentials", () => ({
  resolveProviderApiKey: (provider: string) => (provider === "openrouter" ? mocks.openrouterKey : undefined),
}));
vi.mock("@/lib/utils/google-api", () => ({
  resolveGoogleApiKey: () => mocks.googleKey,
  timeoutSignal: () => new AbortController().signal,
}));
vi.mock("@/lib/env/config", () => ({ getConfig: () => ({ voiceTimeoutMs: 5_000 }) }));
vi.mock("@/lib/redaction/mask-provider", () => ({ maskOutboundText: mocks.maskOutboundText }));
vi.mock("@/lib/files", () => ({
  writeBinaryFile: (name: string, data: Buffer) => {
    mocks.writes.push({ name, bytes: data.length });
    return `C:\\data\\files\\${name}`;
  },
}));

const { generateVoiceTool } = await import("./generate_voice");

const GENERATIVE_ENDPOINT = "https://generativelanguage.googleapis.com/v1beta/models/";
const OPENROUTER_ENDPOINT = "https://openrouter.ai/api/v1/audio/speech";
const PCM = Buffer.from([1, 2, 3, 4]);

const fetchMock = vi.fn();

function makeAgent(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: "agent-1",
    voice_model: "",
    voice_name: "",
    voice_stt_engine: "gemini",
    voice_tts_engine: "gemini",
    voice_openrouter_stt_model: "",
    voice_openrouter_tts_model: "",
    voice_openrouter_voice: "",
    voice_tts_format: "mp3",
    ...overrides,
  };
}

function geminiResponse(data: Buffer = PCM): Response {
  return new Response(
    JSON.stringify({
      candidates: [{
        content: {
          parts: [{ inlineData: { mimeType: "audio/L16;rate=24000", data: data.toString("base64") } }],
        },
      }],
    }),
    { status: 200, headers: { "content-type": "application/json" } },
  );
}

function audioResponse(bytes: number[], contentType: string): Response {
  return new Response(new Uint8Array(bytes), { status: 200, headers: { "content-type": contentType } });
}

async function run(args: Record<string, unknown>) {
  const config = { configurable: { thread_id: "thread-1" } } as unknown as RunnableConfig;
  return JSON.parse(String(await generateVoiceTool.invoke(args as never, config))) as Record<string, unknown>;
}

function lastFetch(): { url: string; init: RequestInit } {
  const call = fetchMock.mock.calls.at(-1) as [string, RequestInit] | undefined;
  if (!call) throw new Error("fetch was not called");
  return { url: String(call[0]), init: call[1] };
}

function lastBody(): Record<string, unknown> {
  return JSON.parse(String(lastFetch().init.body)) as Record<string, unknown>;
}

beforeEach(() => {
  mocks.googleKey = "google-key";
  mocks.openrouterKey = "openrouter-key";
  mocks.agent = makeAgent();
  mocks.writes = [];
  mocks.maskOutboundText.mockClear();
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("generate_voice Gemini synthesis", () => {
  it("uses the agent's Gemini model and voice and writes a wav file", async () => {
    mocks.agent = makeAgent({ voice_model: "gemini-2.5-flash-preview-tts", voice_name: "Puck" });
    fetchMock.mockResolvedValue(geminiResponse());

    const result = await run({ text: "Hello there" });

    const { url, init } = lastFetch();
    expect(url).toBe(`${GENERATIVE_ENDPOINT}gemini-2.5-flash-preview-tts:generateContent?key=google-key`);
    const body = JSON.parse(String(init.body)) as Record<string, unknown>;
    const speechConfig = (body.generationConfig as Record<string, unknown>).speechConfig as Record<string, unknown>;
    expect(speechConfig).toEqual({ voiceConfig: { prebuiltVoiceConfig: { voiceName: "Puck" } } });

    expect(mocks.writes).toHaveLength(1);
    expect(mocks.writes[0].name).toMatch(/^voice-[\w-]+\.wav$/);
    expect(result.bytes).toBe(44 + PCM.length);
    expect(result.bytes).toBe(mocks.writes[0].bytes);
    expect(result.speakers).toBeNull();
    expect(result.url).toBe(`/api/v1/files/${mocks.writes[0].name}`);
    expect(String(result.markdown)).toContain(String(result.url));
  });

  it("falls back to the Gemini model, voice, and wav format defaults", async () => {
    fetchMock.mockResolvedValue(geminiResponse());

    await run({ text: "Defaults" });

    const { url } = lastFetch();
    expect(url).toContain("gemini-2.5-flash-preview-tts");
    const speechConfig = JSON.parse(String(lastFetch().init.body)).generationConfig.speechConfig;
    expect(speechConfig).toEqual({ voiceConfig: { prebuiltVoiceConfig: { voiceName: "Kore" } } });
    expect(mocks.writes[0].name).toMatch(/\.wav$/);
  });

  it("rejects blank text before calling any engine", async () => {
    await expect(run({ text: "   " })).rejects.toThrow(/text is required/);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(mocks.writes).toHaveLength(0);
  });

  it("explains a missing Google credential without calling the provider", async () => {
    mocks.googleKey = null;

    await expect(run({ text: "Hello" })).rejects.toThrow(/Google API key not configured/);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(mocks.writes).toHaveLength(0);
  });

  it("falls back to Gemini for a browser engine selection", async () => {
    mocks.agent = makeAgent({ voice_tts_engine: "browser" });
    fetchMock.mockResolvedValue(geminiResponse());

    const result = await run({ text: "Browser fallback" });

    expect(lastFetch().url).toContain(GENERATIVE_ENDPOINT);
    expect(mocks.writes[0].name).toMatch(/\.wav$/);
    expect(result.bytes).toBe(44 + PCM.length);
  });

  it("falls back to Gemini when the legacy STT inference selects browser", async () => {
    mocks.agent = makeAgent({ voice_stt_engine: "browser", voice_tts_engine: "" });
    fetchMock.mockResolvedValue(geminiResponse());

    await run({ text: "Legacy browser input" });

    expect(lastFetch().url).toContain(GENERATIVE_ENDPOINT);
    expect(mocks.writes[0].name).toMatch(/\.wav$/);
  });

  it("passes Gemini dialogue speakers to the multi-speaker request", async () => {
    fetchMock.mockResolvedValue(geminiResponse());
    const speakers = [
      { name: "Alice", voice_name: "Kore" },
      { name: "Bob", voice_name: "Puck" },
    ];

    const result = await run({ text: "Alice: hi\nBob: hello", speakers });

    const speechConfig = JSON.parse(String(lastFetch().init.body)).generationConfig.speechConfig;
    expect(speechConfig.multiSpeakerVoiceConfig.speakerVoiceConfigs).toEqual([
      { speaker: "Alice", voiceConfig: { prebuiltVoiceConfig: { voiceName: "Kore" } } },
      { speaker: "Bob", voiceConfig: { prebuiltVoiceConfig: { voiceName: "Puck" } } },
    ]);
    expect(result.speakers).toEqual([
      { name: "Alice", voiceName: "Kore" },
      { name: "Bob", voiceName: "Puck" },
    ]);
    expect(mocks.writes[0].name).toMatch(/\.wav$/);
  });
});

describe("generate_voice OpenRouter synthesis", () => {
  it("routes to OpenRouter with its own model, voice, and format fields", async () => {
    mocks.agent = makeAgent({
      voice_tts_engine: "openrouter",
      voice_model: "gemini-only-model",
      voice_name: "GeminiOnlyVoice",
      voice_openrouter_tts_model: "google/gemini-2.5-flash-tts",
      voice_openrouter_voice: "Aoede",
      voice_tts_format: "mp3",
    });
    fetchMock.mockResolvedValue(audioResponse([1, 2, 3], "audio/mpeg"));

    const result = await run({ text: "Hello there" });

    const { url, init } = lastFetch();
    expect(url).toBe(OPENROUTER_ENDPOINT);
    expect((init.headers as Record<string, string>).Authorization).toBe("Bearer openrouter-key");
    expect(lastBody()).toEqual({
      model: "google/gemini-2.5-flash-tts",
      input: "Hello there",
      voice: "Aoede",
      response_format: "mp3",
    });

    expect(mocks.writes).toHaveLength(1);
    expect(mocks.writes[0].name).toMatch(/^voice-[\w-]+\.mp3$/);
    expect(mocks.writes[0].bytes).toBe(3);
    expect(result.bytes).toBe(3);
    expect(result.url).toBe(`/api/v1/files/${mocks.writes[0].name}`);
  });

  it("masks the speech text before it leaves the process", async () => {
    mocks.agent = makeAgent({ voice_tts_engine: "openrouter" });
    fetchMock.mockResolvedValue(audioResponse([1], "audio/mpeg"));

    await run({ text: "Say sk-or-secret now" });

    expect(mocks.maskOutboundText).toHaveBeenCalledWith("Say sk-or-secret now", { speakable: true });
    expect(lastBody().input).toBe("Say redacted now");
    expect(JSON.stringify(lastBody())).not.toContain("sk-or-secret");
  });

  it("sends the stored wav format and writes a wav file for wav audio", async () => {
    mocks.agent = makeAgent({
      voice_tts_engine: "openrouter",
      voice_openrouter_tts_model: "google/gemini-2.5-flash-tts",
      voice_openrouter_voice: "Kore",
      voice_tts_format: "wav",
    });
    fetchMock.mockResolvedValue(audioResponse([9], "audio/wav"));

    const result = await run({ text: "Hello" });

    expect(lastBody().response_format).toBe("wav");
    expect(mocks.writes[0].name).toMatch(/\.wav$/);
    expect(result.bytes).toBe(1);
  });

  it("explains a missing OpenRouter credential without calling the provider", async () => {
    mocks.openrouterKey = null;
    mocks.agent = makeAgent({ voice_tts_engine: "openrouter" });

    await expect(run({ text: "Hello" })).rejects.toThrow(/OpenRouter API key not configured/);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(mocks.writes).toHaveLength(0);
  });

  it("rejects multi-speaker dialogues with a clear Gemini-only error", async () => {
    mocks.agent = makeAgent({ voice_tts_engine: "openrouter" });

    await expect(run({
      text: "Alice: hi\nBob: hello",
      speakers: [
        { name: "Alice", voice_name: "Kore" },
        { name: "Bob", voice_name: "Puck" },
      ],
    })).rejects.toThrow(/multi-speaker is only supported by Gemini TTS/);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(mocks.writes).toHaveLength(0);
  });
});
