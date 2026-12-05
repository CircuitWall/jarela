import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NextRequest } from "next/server";

const tmpRoot = mkdtempSync(join(tmpdir(), "jarela-test-voice-transcribe-"));
process.env.JARELA_DB_DIR = tmpRoot;

const hoisted = vi.hoisted(() => {
  class WhisperModelNotReadyError extends Error {
    readonly transient = true;
  }
  return {
    WhisperModelNotReadyError,
    whisperModelState: { state: "ready" as "ready" | "downloading" | "missing" | "failed", totalBytes: 42 },
    transcribeWithWhisper: null as null | (() => Promise<string>),
  };
});

vi.mock("@/lib/voice/gemini", () => ({
  resolveGoogleApiKey: vi.fn(() => null as string | null),
  geminiStt: vi.fn(async () => ({ text: "gemini transcript" })),
}));
vi.mock("@/lib/voice/openrouter/stt", () => ({
  openrouterStt: vi.fn(async () => ({ text: "openrouter transcript" })),
}));
vi.mock("@/lib/voice/whisper", () => ({
  whisperTranscribe: vi.fn(async () => "whisper transcript"),
}));
vi.mock("@/lib/providers/credentials", () => ({
  resolveProviderApiKey: vi.fn(() => undefined as string | undefined),
}));
vi.mock("@/lib/voice/whisper-model", () => ({
  WhisperModelNotReadyError: hoisted.WhisperModelNotReadyError,
  getWhisperModelStatus: () => hoisted.whisperModelState,
  startWhisperModelDownload: vi.fn(async () => ""),
}));

const { upsertAgentConfig } = await import("@/lib/stores/agent-configs");
const credentials = await import("@/lib/providers/credentials");
const gemini = await import("@/lib/voice/gemini");
const openrouter = await import("@/lib/voice/openrouter/stt");
const whisper = await import("@/lib/voice/whisper");
const { POST } = await import("./route");

afterAll(() => {
  try { rmSync(tmpRoot, { recursive: true, force: true }); } catch { /* ignore */ }
});

beforeEach(() => {
  vi.mocked(gemini.resolveGoogleApiKey).mockReturnValue(null);
  vi.mocked(credentials.resolveProviderApiKey).mockReturnValue(undefined);
  vi.mocked(openrouter.openrouterStt).mockResolvedValue({ text: "openrouter transcript" });
  vi.mocked(whisper.whisperTranscribe).mockResolvedValue("whisper transcript");
  hoisted.whisperModelState.state = "ready";
  upsertAgentConfig({
    id: "voice-agent",
    name: "Voice",
    identity: "",
    instructions: "",
    tools: [],
    voice_enabled: true,
    voice_stt_engine: "whisper",
  });
});

function wav(size = 8): Blob {
  return new Blob([new Uint8Array(size)], { type: "audio/wav" });
}

function post(fields: { agent_id?: string; engine?: string; language?: string; audio?: Blob }): NextRequest {
  const form = new FormData();
  if (fields.agent_id !== undefined) form.append("agent_id", fields.agent_id);
  if (fields.engine !== undefined) form.append("engine", fields.engine);
  if (fields.language !== undefined) form.append("language", fields.language);
  if (fields.audio) form.append("audio", fields.audio, "voice.wav");
  return new NextRequest("http://localhost/api/v1/voice/transcribe", { method: "POST", body: form });
}

describe("POST /api/v1/voice/transcribe engine dispatch", () => {
  it("uses the agent's stored engine when the form omits one", async () => {
    const res = await POST(post({ agent_id: "voice-agent", audio: wav() }));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ text: "whisper transcript", engine: "whisper" });
    expect(gemini.geminiStt).not.toHaveBeenCalled();
  });

  it("routes explicit whisper requests through the local model", async () => {
    const res = await POST(post({ agent_id: "voice-agent", engine: "whisper", audio: wav() }));
    expect(res.status).toBe(200);
    expect(whisper.whisperTranscribe).toHaveBeenCalledTimes(1);
    expect(await res.json()).toEqual({ text: "whisper transcript", engine: "whisper" });
  });

  it("rejects compressed audio for whisper", async () => {
    const res = await POST(post({
      agent_id: "voice-agent",
      engine: "whisper",
      audio: new Blob([new Uint8Array(4)], { type: "audio/webm" }),
    }));
    expect(res.status).toBe(415);
    expect(whisper.whisperTranscribe).not.toHaveBeenCalled();
  });

  it("reports a transient 409 while the whisper model downloads", async () => {
    vi.mocked(whisper.whisperTranscribe).mockRejectedValueOnce(
      new hoisted.WhisperModelNotReadyError("the Whisper model is downloading"),
    );
    hoisted.whisperModelState.state = "downloading";
    const res = await POST(post({ agent_id: "voice-agent", engine: "whisper", audio: wav() }));
    expect(res.status).toBe(409);
    const body = await res.json() as { error: string; model: { state: string } };
    expect(body.error).toContain("downloading");
    expect(body.model.state).toBe("downloading");
  });

  it("keeps the Gemini path working when a key is configured", async () => {
    vi.mocked(gemini.resolveGoogleApiKey).mockReturnValue("test-key");
    const res = await POST(post({ agent_id: "voice-agent", engine: "gemini", audio: wav() }));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ text: "gemini transcript", engine: "gemini" });
  });

  it("explains the missing Google key for Gemini requests", async () => {
    const res = await POST(post({ agent_id: "voice-agent", engine: "gemini", audio: wav() }));
    expect(res.status).toBe(400);
    expect((await res.json() as { error: string }).error).toContain("Google API key");
  });

  it("uses the agent's stored OpenRouter engine and forwards model, language, and full MIME type", async () => {
    vi.mocked(credentials.resolveProviderApiKey).mockReturnValue("openrouter-key");
    upsertAgentConfig({
      id: "openrouter-agent",
      name: "OpenRouter",
      identity: "",
      instructions: "",
      tools: [],
      voice_enabled: true,
      voice_stt_engine: "openrouter",
      voice_openrouter_stt_model: "openai/gpt-4o-transcribe",
    });
    const res = await POST(post({
      agent_id: "openrouter-agent",
      language: " zh ",
      audio: new Blob([new Uint8Array([1, 2, 3, 4])], { type: "audio/webm;codecs=opus" }),
    }));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ text: "openrouter transcript", engine: "openrouter" });
    expect(credentials.resolveProviderApiKey).toHaveBeenCalledWith("openrouter", {});
    expect(openrouter.openrouterStt).toHaveBeenCalledWith({
      apiKey: "openrouter-key",
      model: "openai/gpt-4o-transcribe",
      audio: Buffer.from([1, 2, 3, 4]),
      mimeType: "audio/webm;codecs=opus",
      language: "zh",
    });
  });

  it("routes explicit OpenRouter requests through the OpenRouter client with the agent's default model", async () => {
    vi.mocked(credentials.resolveProviderApiKey).mockReturnValue("openrouter-key");
    const res = await POST(post({ agent_id: "voice-agent", engine: "openrouter", audio: wav() }));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ text: "openrouter transcript", engine: "openrouter" });
    expect(openrouter.openrouterStt).toHaveBeenCalledWith({
      apiKey: "openrouter-key",
      model: "openai/whisper-1",
      audio: expect.any(Buffer) as Buffer,
      mimeType: "audio/wav",
      language: undefined,
    });
    expect(whisper.whisperTranscribe).not.toHaveBeenCalled();
  });

  it("explains the missing OpenRouter key", async () => {
    const res = await POST(post({ agent_id: "voice-agent", engine: "openrouter", audio: wav() }));
    expect(res.status).toBe(400);
    expect((await res.json() as { error: string }).error).toContain("OpenRouter API key");
    expect(openrouter.openrouterStt).not.toHaveBeenCalled();
  });

  it("rejects audio types the selected engine does not accept", async () => {
    vi.mocked(credentials.resolveProviderApiKey).mockReturnValue("openrouter-key");
    const res = await POST(post({
      agent_id: "voice-agent",
      engine: "openrouter",
      audio: new Blob([new Uint8Array(4)], { type: "audio/amr" }),
    }));
    expect(res.status).toBe(415);
    expect((await res.json() as { error: string }).error).toContain("audio/amr");
    expect(openrouter.openrouterStt).not.toHaveBeenCalled();
  });

  it("maps OpenRouter provider failures to 502", async () => {
    vi.mocked(credentials.resolveProviderApiKey).mockReturnValue("openrouter-key");
    vi.mocked(openrouter.openrouterStt).mockRejectedValueOnce(new Error("OpenRouter STT 500: upstream failed"));
    const res = await POST(post({ agent_id: "voice-agent", engine: "openrouter", audio: wav() }));
    expect(res.status).toBe(502);
    expect((await res.json() as { error: string }).error).toContain("OpenRouter STT 500");
  });

  it("rejects unknown and client-only engines", async () => {
    const unknown = await POST(post({ agent_id: "voice-agent", engine: "sphinx", audio: wav() }));
    expect(unknown.status).toBe(400);
    const browser = await POST(post({ agent_id: "voice-agent", engine: "browser", audio: wav() }));
    expect(browser.status).toBe(400);
    expect((await browser.json() as { error: string }).error).toContain("client");
  });

  it("still requires voice to be enabled for the agent", async () => {
    upsertAgentConfig({ id: "quiet-agent", name: "Quiet", identity: "", instructions: "", tools: [], voice_enabled: false });
    const res = await POST(post({ agent_id: "quiet-agent", audio: wav() }));
    expect(res.status).toBe(400);
    expect((await res.json() as { error: string }).error).toContain("not enabled");
  });
});
