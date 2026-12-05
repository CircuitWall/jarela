import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NextRequest } from "next/server";
import type { UpsertAgentInput } from "@/lib/stores/agent-configs";

const tmpRoot = mkdtempSync(join(tmpdir(), "jarela-test-voice-tts-"));
process.env.JARELA_DB_DIR = tmpRoot;

vi.mock("@/lib/voice/gemini", () => ({
  resolveGoogleApiKey: vi.fn(() => null as string | null),
  geminiTts: vi.fn(async () => ({ wav: Buffer.from("gemini-wav"), mime: "audio/wav" })),
}));
vi.mock("@/lib/voice/openrouter/tts", () => ({
  openrouterTts: vi.fn(async () => ({ audio: Buffer.from("openrouter-mp3"), mime: "audio/mpeg" })),
}));
vi.mock("@/lib/providers/credentials", () => ({
  resolveProviderApiKey: vi.fn(() => undefined as string | undefined),
}));

const { upsertAgentConfig } = await import("@/lib/stores/agent-configs");
const credentials = await import("@/lib/providers/credentials");
const gemini = await import("@/lib/voice/gemini");
const openrouter = await import("@/lib/voice/openrouter/tts");
const { POST } = await import("./route");

afterAll(() => {
  try { rmSync(tmpRoot, { recursive: true, force: true }); } catch { /* ignore */ }
});

function post(body: Record<string, unknown>): NextRequest {
  return new NextRequest("http://localhost/api/v1/voice/tts", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

function openRouterAgent(id: string, overrides: Partial<UpsertAgentInput> = {}) {
  upsertAgentConfig({
    id,
    name: "OpenRouter",
    identity: "",
    instructions: "",
    tools: [],
    voice_enabled: true,
    voice_stt_engine: "gemini",
    voice_tts_engine: "openrouter",
    voice_openrouter_tts_model: "google/gemini-2.5-flash-tts",
    voice_openrouter_voice: "Kore",
    voice_tts_format: "mp3",
    ...overrides,
  });
}

beforeEach(() => {
  vi.mocked(gemini.resolveGoogleApiKey).mockReturnValue(null);
  vi.mocked(credentials.resolveProviderApiKey).mockReturnValue(undefined);
  vi.mocked(gemini.geminiTts).mockResolvedValue({ wav: Buffer.from("gemini-wav"), mime: "audio/wav" });
  vi.mocked(openrouter.openrouterTts).mockResolvedValue({ audio: Buffer.from("openrouter-mp3"), mime: "audio/mpeg" });
  upsertAgentConfig({
    id: "voice-agent",
    name: "Voice",
    identity: "",
    instructions: "",
    tools: [],
    voice_enabled: true,
    voice_stt_engine: "gemini",
    voice_tts_engine: "gemini",
  });
});

describe("POST /api/v1/voice/tts engine dispatch", () => {
  it("returns Gemini WAV with the result content type, length, and no-store caching", async () => {
    vi.mocked(gemini.resolveGoogleApiKey).mockReturnValue("google-key");
    const res = await POST(post({
      agent_id: "voice-agent",
      text: "  Hello  ",
      style: "  warm  ",
      model: "  custom-tts  ",
      voice_name: "  Puck  ",
    }));

    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("audio/wav");
    expect(res.headers.get("content-length")).toBe(String(Buffer.byteLength("gemini-wav")));
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(Buffer.from(await res.arrayBuffer()).toString()).toBe("gemini-wav");
    expect(gemini.geminiTts).toHaveBeenCalledWith({
      apiKey: "google-key",
      model: "custom-tts",
      voiceName: "Puck",
      text: "Hello",
      style: "warm",
    });
    expect(openrouter.openrouterTts).not.toHaveBeenCalled();
  });

  it("returns OpenRouter mp3 using the agent's OpenRouter model, voice, and format", async () => {
    vi.mocked(credentials.resolveProviderApiKey).mockReturnValue("openrouter-key");
    openRouterAgent("openrouter-agent", {
      voice_openrouter_tts_model: "openai/gpt-4o-mini-tts",
      voice_openrouter_voice: "Ash",
      voice_tts_format: "mp3",
    });

    const res = await POST(post({ agent_id: "openrouter-agent", text: "Hello" }));

    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("audio/mpeg");
    expect(res.headers.get("content-length")).toBe(String(Buffer.byteLength("openrouter-mp3")));
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(Buffer.from(await res.arrayBuffer()).toString()).toBe("openrouter-mp3");
    expect(credentials.resolveProviderApiKey).toHaveBeenCalledWith("openrouter", {});
    expect(openrouter.openrouterTts).toHaveBeenCalledWith({
      apiKey: "openrouter-key",
      text: "Hello",
      style: undefined,
      model: "openai/gpt-4o-mini-tts",
      voice: "Ash",
      format: "mp3",
    });
    expect(gemini.geminiTts).not.toHaveBeenCalled();
  });

  it("lets body model and voice_name overrides win over the agent's OpenRouter settings", async () => {
    vi.mocked(credentials.resolveProviderApiKey).mockReturnValue("openrouter-key");
    openRouterAgent("openrouter-override-agent");

    const res = await POST(post({
      agent_id: "openrouter-override-agent",
      text: "Hello",
      model: "override-model",
      voice_name: "OverrideVoice",
    }));

    expect(res.status).toBe(200);
    expect(openrouter.openrouterTts).toHaveBeenCalledWith(expect.objectContaining({
      model: "override-model",
      voice: "OverrideVoice",
    }));
  });

  it("honors a stored wav format for OpenRouter synthesis", async () => {
    vi.mocked(credentials.resolveProviderApiKey).mockReturnValue("openrouter-key");
    vi.mocked(openrouter.openrouterTts).mockResolvedValueOnce({ audio: Buffer.from("openrouter-wav"), mime: "audio/wav" });
    openRouterAgent("openrouter-wav-agent", { voice_tts_format: "wav" });

    const res = await POST(post({ agent_id: "openrouter-wav-agent", text: "Hello" }));

    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("audio/wav");
    expect(openrouter.openrouterTts).toHaveBeenCalledWith(expect.objectContaining({ format: "wav" }));
  });

  it("explains the missing Google key", async () => {
    const res = await POST(post({ agent_id: "voice-agent", text: "Hello" }));

    expect(res.status).toBe(400);
    expect((await res.json() as { error: string }).error).toContain("Google API key");
    expect(gemini.geminiTts).not.toHaveBeenCalled();
  });

  it("explains the missing OpenRouter key", async () => {
    openRouterAgent("openrouter-no-key-agent");
    const res = await POST(post({ agent_id: "openrouter-no-key-agent", text: "Hello" }));

    expect(res.status).toBe(400);
    expect((await res.json() as { error: string }).error).toContain("OpenRouter API key");
    expect(openrouter.openrouterTts).not.toHaveBeenCalled();
  });

  it("maps Gemini provider failures to 502", async () => {
    vi.mocked(gemini.resolveGoogleApiKey).mockReturnValue("google-key");
    vi.mocked(gemini.geminiTts).mockRejectedValueOnce(new Error("Gemini TTS 500: upstream failed"));

    const res = await POST(post({ agent_id: "voice-agent", text: "Hello" }));

    expect(res.status).toBe(502);
    expect((await res.json() as { error: string }).error).toContain("Gemini TTS 500");
  });

  it("maps OpenRouter provider failures to 502", async () => {
    vi.mocked(credentials.resolveProviderApiKey).mockReturnValue("openrouter-key");
    vi.mocked(openrouter.openrouterTts).mockRejectedValueOnce(new Error("OpenRouter TTS 500: upstream failed"));
    openRouterAgent("openrouter-failing-agent");

    const res = await POST(post({ agent_id: "openrouter-failing-agent", text: "Hello" }));

    expect(res.status).toBe(502);
    expect((await res.json() as { error: string }).error).toContain("OpenRouter TTS 500");
  });

  it("returns 404 for an unknown agent", async () => {
    const res = await POST(post({ agent_id: "missing-agent", text: "Hello" }));

    expect(res.status).toBe(404);
    expect(gemini.geminiTts).not.toHaveBeenCalled();
  });

  it("falls back to Gemini for an agent that explicitly selects browser voices", async () => {
    vi.mocked(gemini.resolveGoogleApiKey).mockReturnValue("google-key");
    upsertAgentConfig({
      id: "browser-voice-agent",
      name: "Browser Voice",
      identity: "",
      instructions: "",
      tools: [],
      voice_enabled: true,
      voice_stt_engine: "gemini",
      voice_tts_engine: "browser",
    });

    const res = await POST(post({ agent_id: "browser-voice-agent", text: "Hello" }));

    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("audio/wav");
    expect(gemini.geminiTts).toHaveBeenCalledWith(expect.objectContaining({
      apiKey: "google-key",
      model: "gemini-2.5-flash-preview-tts",
      voiceName: "Kore",
    }));
    expect(openrouter.openrouterTts).not.toHaveBeenCalled();
  });

  it("keeps the legacy Whisper-STT to browser to Gemini fallback chain", async () => {
    vi.mocked(gemini.resolveGoogleApiKey).mockReturnValue("google-key");
    upsertAgentConfig({
      id: "legacy-voice-agent",
      name: "Legacy Voice",
      identity: "",
      instructions: "",
      tools: [],
      voice_enabled: true,
      voice_stt_engine: "whisper",
    });

    const res = await POST(post({ agent_id: "legacy-voice-agent", text: "Hello" }));

    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("audio/wav");
    expect(gemini.geminiTts).toHaveBeenCalledTimes(1);
    expect(openrouter.openrouterTts).not.toHaveBeenCalled();
  });

  it("still requires voice to be enabled for the agent", async () => {
    upsertAgentConfig({ id: "quiet-agent", name: "Quiet", identity: "", instructions: "", tools: [], voice_enabled: false });

    const res = await POST(post({ agent_id: "quiet-agent", text: "Hello" }));

    expect(res.status).toBe(400);
    expect((await res.json() as { error: string }).error).toContain("not enabled");
  });
});
