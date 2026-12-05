// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import { AppProvider } from "@/contexts/AppContext";
import type { AgentEditorForm } from "./useAgentEditorForm";
import { VoiceFields } from "./VoiceFields";

const catalogs = vi.hoisted(() => ({ openrouterModels: vi.fn() }));
vi.mock("@/api/client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/api/client")>();
  return {
    ...actual,
    api: {
      ...actual.api,
      voice: { openrouterModels: catalogs.openrouterModels },
    },
  };
});

function form(overrides: Partial<AgentEditorForm> = {}): AgentEditorForm {
  const set = () => vi.fn();
  return {
    voiceEnabled: true,
    setVoiceEnabled: set(),
    voiceSttEngine: "openrouter",
    setVoiceSttEngine: set(),
    voiceSttModel: "gemini-2.5-flash",
    setVoiceSttModel: set(),
    voiceTtsEngine: "openrouter",
    setVoiceTtsEngine: set(),
    voiceModel: "gemini-2.5-flash-preview-tts",
    setVoiceModel: set(),
    voiceName: "Kore",
    setVoiceName: set(),
    voiceOpenrouterSttModel: "openai/whisper-1",
    setVoiceOpenrouterSttModel: set(),
    voiceOpenrouterTtsModel: "google/gemini-2.5-flash-tts",
    setVoiceOpenrouterTtsModel: set(),
    voiceOpenrouterVoice: "Kore",
    setVoiceOpenrouterVoice: set(),
    voiceTtsFormat: "mp3",
    setVoiceTtsFormat: set(),
    voiceAutoSpeak: true,
    setVoiceAutoSpeak: set(),
    voiceBrowserVoice: "",
    setVoiceBrowserVoice: set(),
    ...overrides,
  } as unknown as AgentEditorForm;
}

beforeEach(() => {
  catalogs.openrouterModels.mockReset().mockImplementation(async (kind: string) => {
    if (kind === "transcriptions") {
      return {
        models: [{ id: "openai/whisper-1", label: "OpenAI: Whisper 1", voices: [], formats: [] }],
      };
    }
    return {
      models: [{
        id: "google/gemini-2.5-flash-tts",
        label: "Google: Gemini 2.5 Flash TTS",
        voices: [{ id: "Kore", label: "Kore" }, { id: "Puck", label: "Puck" }],
        formats: ["wav"],
      }],
    };
  });
});

describe("VoiceFields OpenRouter catalogs", () => {
  it("renders OpenRouter models and voices with the same option structure as Gemini", async () => {
    const f = form();
    render(
      <AppProvider>
        <VoiceFields
          form={f}
          models={[]}
          integrations={[]}
          selectedModel={undefined}
          onClose={vi.fn()}
        />
      </AppProvider>,
    );

    await waitFor(() => expect(catalogs.openrouterModels).toHaveBeenCalledWith("transcriptions"));
    expect(catalogs.openrouterModels).toHaveBeenCalledWith("speech");

    expect(await screen.findByRole("option", { name: "openai/whisper-1 — OpenAI: Whisper 1" })).toBeTruthy();
    expect(await screen.findByRole("option", { name: "google/gemini-2.5-flash-tts — Google: Gemini 2.5 Flash TTS" })).toBeTruthy();
    expect(await screen.findByRole("option", { name: "Kore — Kore" })).toBeTruthy();
    expect(screen.getByRole("option", { name: "Puck — Puck" })).toBeTruthy();
    // Gemini TTS over OpenRouter supports wav, not the stored mp3 default.
    await waitFor(() => expect(f.setVoiceTtsFormat).toHaveBeenCalledWith("wav"));
  });

  it("keeps the saved model selectable when discovery omits it", async () => {
    catalogs.openrouterModels.mockResolvedValue({
      models: [{ id: "openai/whisper-1", label: "OpenAI: Whisper 1", voices: [], formats: [] }],
    });

    render(
      <AppProvider>
        <VoiceFields
          form={form({ voiceOpenrouterSttModel: "custom/provider", voiceOpenrouterTtsModel: "custom/tts" })}
          models={[]}
          integrations={[]}
          selectedModel={undefined}
          onClose={vi.fn()}
        />
      </AppProvider>,
    );

    expect(await screen.findByRole("option", { name: "custom/provider — custom/provider (saved)" })).toBeTruthy();
    expect(await screen.findByRole("option", { name: "custom/tts — custom/tts (saved)" })).toBeTruthy();
  });
});
