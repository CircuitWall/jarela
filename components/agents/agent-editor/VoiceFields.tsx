import { Field } from "@/components/ui/Field";
import { Checkbox } from "@/components/ui/Checkbox";
import { Button } from "@/components/ui/Button";
import { useCallback, useEffect, useState } from "react";
import { Select } from "@/components/ui/Select";
import { api } from "@/api/client";
import {
  GEMINI_VOICES,
  withSavedOption,
  type VoiceProviderModel,
} from "@/lib/voice/constants";
import { isBrowserVoiceMissing, listBrowserVoices, type BrowserVoiceOption } from "@/lib/voice/tts/browser-voice";
import { STT_ENGINE_INFO } from "@/lib/voice/stt/types";
import { TTS_ENGINE_INFO, type VoiceTtsFormat } from "@/lib/voice/tts/engine";
import { useAppContext } from "@/contexts/AppContext";
import { computeFeatureReadiness } from "@/lib/ui/feature-readiness";
import { errorMessage } from "@/lib/utils/error";
import type { IntegrationStatus, ModelConfig } from "@/api/types";
import type { AgentEditorForm } from "./useAgentEditorForm";

interface Props {
  form: AgentEditorForm;
  models: ModelConfig[];
  integrations: IntegrationStatus[];
  selectedModel: ModelConfig | undefined;
  onClose: (after?: () => void) => void;
}

export function VoiceFields({ form, models, integrations, selectedModel, onClose }: Props) {
  const { dispatch } = useAppContext();
  const readiness = computeFeatureReadiness({
    models,
    integrations,
    selectedProvider: selectedModel?.provider,
    selectedModelId: selectedModel?.model_id,
  });
  const openCredentials = () => onClose(() => {
    dispatch({ type: "SET_TAB", tab: "credentials" });
    dispatch({ type: "SET_SELECTION", tab: "credentials", itemId: "list" });
  });
  return (
    <>
      <Checkbox checked={form.voiceEnabled} onChange={(e) => form.setVoiceEnabled(e.target.checked)}>
        <span className="text-xs text-fg-subtle">Enable voice</span>
      </Checkbox>
      <p className="text-[11px] text-fg-faint">
        When on, the chat input shows a microphone and assistant replies show a play button.
        Spoken replies follow the selected text-to-speech engine: Gemini needs the Google
        integration, OpenRouter needs the OpenRouter integration, and Browser voices run on
        this device.
      </p>
      {form.voiceTtsEngine === "gemini" && !readiness.hasGoogleIntegration && (
        <VoiceReadinessNotice provider="Gemini" onOpenCredentials={openCredentials} />
      )}
      {form.voiceTtsEngine === "openrouter" && !readiness.hasOpenRouterIntegration && (
        <VoiceReadinessNotice provider="OpenRouter" onOpenCredentials={openCredentials} />
      )}
      <VoicePickers form={form} />
    </>
  );
}

function VoiceSelect({ label, value, onChange, disabled, children }: {
  label: string;
  value: string;
  onChange: (value: string) => void;
  disabled: boolean;
  children: React.ReactNode;
}) {
  return (
    <Field label={<>{label}</>}>
      <Select value={value} onChange={(e) => onChange(e.target.value)} disabled={disabled}>
        {children}
      </Select>
    </Field>
  );
}

function VoicePickers({ form }: { form: AgentEditorForm }) {
  const disabled = !form.voiceEnabled;
  const sttCatalog = useVoiceCatalog(form.voiceEnabled, "stt");
  const ttsCatalog = useVoiceCatalog(form.voiceEnabled, "tts");

  const sttValue = form.voiceSttEngine === "gemini"
    ? `gemini:${form.voiceSttModel}`
    : form.voiceSttEngine === "openrouter"
      ? `openrouter:${form.voiceOpenrouterSttModel}`
      : form.voiceSttEngine;
  const geminiStt = providerOptions(sttCatalog.models, "gemini", form.voiceSttEngine === "gemini" ? form.voiceSttModel : null);
  const openrouterStt = providerOptions(sttCatalog.models, "openrouter", form.voiceSttEngine === "openrouter" ? form.voiceOpenrouterSttModel : null);
  const catalogError = sttCatalog.error;

  function onSttChange(value: string): void {
    if (value === "browser" || value === "whisper") {
      form.setVoiceSttEngine(value);
      return;
    }
    const [provider, ...rest] = value.split(":");
    const model = rest.join(":");
    if (provider === "gemini") {
      form.setVoiceSttEngine("gemini");
      form.setVoiceSttModel(model);
    } else if (provider === "openrouter") {
      form.setVoiceSttEngine("openrouter");
      form.setVoiceOpenrouterSttModel(model);
    }
  }

  return (
    <>
      <VoiceSelect label="Speech recognition" value={sttValue} onChange={onSttChange} disabled={disabled}>
        <option value="browser">{STT_ENGINE_INFO.browser.label}</option>
        <option value="whisper">{STT_ENGINE_INFO.whisper.label}</option>
        <optgroup label="Gemini">
          {geminiStt.map((model) => (
            <option key={`gemini:${model.id}`} value={`gemini:${model.id}`}>{model.id} — {model.label}</option>
          ))}
        </optgroup>
        <optgroup label="OpenRouter">
          {openrouterStt.map((model) => (
            <option key={`openrouter:${model.id}`} value={`openrouter:${model.id}`}>{model.id} — {model.label}</option>
          ))}
        </optgroup>
      </VoiceSelect>
      <p className="text-[11px] text-fg-faint">
        Browser: free and instant, but Chromium/Safari only and weaker on technical terms.
        Chrome and Edge may send audio to the browser vendor&apos;s speech service.
        Whisper: runs locally on this machine after a one-time ~45 MB model download.
        Gemini and OpenRouter models send audio to the selected provider and need that
        provider&apos;s integration.
      </p>
      {form.voiceEnabled && form.voiceSttEngine === "whisper" && <WhisperModelPanel />}
      {catalogError && (
        <p className="text-[11px] text-amber-700 dark:text-amber-300">
          Some models could not be discovered: {catalogError}. Saved choices remain selectable.
        </p>
      )}

      <TextToSpeechPicker form={form} catalog={ttsCatalog} disabled={disabled} />
      <Checkbox checked={form.voiceAutoSpeak} onChange={(e) => form.setVoiceAutoSpeak(e.target.checked)} disabled={disabled}>
        <span className="text-xs text-fg-subtle">Auto-speak reply when I send a voice message</span>
      </Checkbox>
    </>
  );
}

/** Text-to-speech model, voice, and format controls. */
function TextToSpeechPicker({ form, catalog, disabled }: {
  form: AgentEditorForm;
  catalog: { models: VoiceProviderModel[]; error: string | null };
  disabled: boolean;
}) {
  const value = form.voiceTtsEngine === "gemini"
    ? `gemini:${form.voiceModel}`
    : form.voiceTtsEngine === "openrouter"
      ? `openrouter:${form.voiceOpenrouterTtsModel}`
      : "browser";
  const gemini = providerOptions(catalog.models, "gemini", form.voiceTtsEngine === "gemini" ? form.voiceModel : null);
  const openrouter = providerOptions(catalog.models, "openrouter", form.voiceTtsEngine === "openrouter" ? form.voiceOpenrouterTtsModel : null);
  const selectedOpenRouter = catalog.models.find(
    (model) => model.provider === "openrouter" && model.id === form.voiceOpenrouterTtsModel,
  );
  const selectedGemini = catalog.models.find(
    (model) => model.provider === "gemini" && model.id === form.voiceModel,
  );
  const selectedVoices = form.voiceTtsEngine === "openrouter"
    ? selectedOpenRouter?.voices ?? []
    : selectedGemini?.voices ?? GEMINI_VOICES;
  const voiceOptions = withSavedOption(
    selectedVoices,
    form.voiceTtsEngine === "openrouter" ? form.voiceOpenrouterVoice : form.voiceName,
  );
  const formatOptions = form.voiceTtsEngine === "openrouter" && selectedOpenRouter?.formats.length
    ? selectedOpenRouter.formats
    : (["mp3", "wav"] as const);

  useEffect(() => {
    if (!form.voiceEnabled || form.voiceTtsEngine !== "openrouter") return;
    if (!selectedOpenRouter || selectedOpenRouter.formats.length === 0) return;
    if (!selectedOpenRouter.formats.includes(form.voiceTtsFormat)) {
      form.setVoiceTtsFormat(selectedOpenRouter.formats[0]);
    }
  }, [form, form.voiceEnabled, form.voiceTtsEngine, form.voiceTtsFormat, selectedOpenRouter]);

  useEffect(() => {
    if (!form.voiceEnabled || form.voiceTtsEngine !== "openrouter") return;
    if (!selectedOpenRouter || selectedOpenRouter.voices.length === 0) return;
    // Only seed an empty selection. A saved/custom voice missing from the
    // discovered catalog stays selectable through withSavedOption(); replacing
    // it here silently changed the agent on the next save.
    if (!form.voiceOpenrouterVoice) {
      form.setVoiceOpenrouterVoice(selectedOpenRouter.voices[0].id);
    }
  }, [form, form.voiceEnabled, form.voiceTtsEngine, form.voiceOpenrouterVoice, selectedOpenRouter]);

  function setOpenRouterModel(id: string): void {
    form.setVoiceOpenrouterTtsModel(id);
    const selected = catalog.models.find((model) => model.provider === "openrouter" && model.id === id);
    if (!selected) return;
    if (selected.voices.length > 0 && !selected.voices.some((voice) => voice.id === form.voiceOpenrouterVoice)) {
      form.setVoiceOpenrouterVoice(selected.voices[0].id);
    }
    if (selected.formats.length > 0 && !selected.formats.includes(form.voiceTtsFormat)) {
      form.setVoiceTtsFormat(selected.formats[0]);
    }
  }

  function onChange(next: string): void {
    if (next === "browser") {
      form.setVoiceTtsEngine("browser");
      return;
    }
    const [provider, ...rest] = next.split(":");
    const model = rest.join(":");
    if (provider === "gemini") {
      form.setVoiceTtsEngine("gemini");
      form.setVoiceModel(model);
    } else if (provider === "openrouter") {
      form.setVoiceTtsEngine("openrouter");
      setOpenRouterModel(model);
    }
  }

  return (
    <>
      <VoiceSelect label="Text-to-speech" value={value} onChange={onChange} disabled={disabled}>
        <option value="browser">{TTS_ENGINE_INFO.browser.label}</option>
        <optgroup label="Gemini">
          {gemini.map((model) => (
            <option key={`gemini:${model.id}`} value={`gemini:${model.id}`}>{model.id} — {model.label}</option>
          ))}
        </optgroup>
        <optgroup label="OpenRouter">
          {openrouter.map((model) => (
            <option key={`openrouter:${model.id}`} value={`openrouter:${model.id}`}>{model.id} — {model.label}</option>
          ))}
        </optgroup>
      </VoiceSelect>

      {form.voiceTtsEngine === "gemini" && (
        <VoiceSelect label="Voice" value={form.voiceName} onChange={form.setVoiceName} disabled={disabled}>
          {voiceOptions.map((voice) => <option key={voice.id} value={voice.id}>{voice.label}</option>)}
        </VoiceSelect>
      )}

      {form.voiceTtsEngine === "openrouter" && (
        <>
          <VoiceSelect
            label="Voice"
            value={form.voiceOpenrouterVoice}
            onChange={form.setVoiceOpenrouterVoice}
            disabled={disabled}
          >
            {voiceOptions.map((voice) => <option key={voice.id} value={voice.id}>{voice.label}</option>)}
          </VoiceSelect>
          <VoiceSelect
            label="Audio format"
            value={form.voiceTtsFormat}
            onChange={(v) => form.setVoiceTtsFormat(v as VoiceTtsFormat)}
            disabled={disabled}
          >
            {formatOptions.map((format) => (
              <option key={format} value={format}>{format.toUpperCase()}</option>
            ))}
          </VoiceSelect>
          <p className="text-[11px] text-fg-faint">
            Spoken replies and the agent&apos;s generate_voice tool use the selected model, voice,
            and format through OpenRouter.
          </p>
          {catalog.error && (
            <p className="text-[11px] text-amber-700 dark:text-amber-300">
              Some models could not be discovered: {catalog.error}. Saved choices remain selectable.
            </p>
          )}
        </>
      )}

      {form.voiceTtsEngine === "browser" && (
        <>
          <BrowserVoicePicker form={form} />
          <p className="text-[11px] text-fg-faint">
            Spoken replies use this device&apos;s voices — pick one above, or keep the device
            default. When this browser cannot synthesize speech, replies fall back to Gemini TTS.
            The generate_voice tool always produces a server-side file, so it uses Gemini instead
            of device voices.
          </p>
        </>
      )}
    </>
  );
}

/** Group one provider's rows and keep the current saved value selectable. */
function providerOptions(
  models: VoiceProviderModel[],
  provider: "gemini" | "openrouter",
  saved: string | null,
) {
  const rows = models
    .filter((model) => model.provider === provider)
    .map(({ id, label }) => ({ id, label }));
  return withSavedOption(rows, saved);
}

/** Loads the unified capability catalog only while voice is enabled. */
function useVoiceCatalog(enabled: boolean, kind: "stt" | "tts") {
  const [models, setModels] = useState<VoiceProviderModel[]>([]);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    if (!enabled) return;
    let cancelled = false;
    void api.voice.models(kind)
      .then((res) => {
        if (cancelled) return;
        setModels(res.models);
        setError(res.error ?? null);
      })
      .catch((err) => {
        if (!cancelled) setError(errorMessage(err));
      });
    return () => { cancelled = true; };
  }, [enabled, kind]);
  return { models, error };
}

/** Device voices for the Browser/Whisper reply path (ADR-0124). */
function useDeviceVoices(): BrowserVoiceOption[] {
  const [voices, setVoices] = useState<BrowserVoiceOption[]>(() => listBrowserVoices());
  useEffect(() => {
    const synth = typeof window === "undefined" ? null : window.speechSynthesis;
    if (!synth) return;
    const refresh = () => setVoices(listBrowserVoices());
    refresh();
    // Chrome/Edge fill the list after `voiceschanged`, sometimes seconds later.
    const previous = synth.onvoiceschanged;
    synth.onvoiceschanged = refresh;
    return () => { synth.onvoiceschanged = previous; };
  }, []);
  return voices;
}

function BrowserVoicePicker({ form }: { form: AgentEditorForm }) {
  const voices = useDeviceVoices();
  const missing = isBrowserVoiceMissing(form.voiceBrowserVoice);
  return (
    <Field label="Device voice">
      <Select value={form.voiceBrowserVoice} onChange={(e) => form.setVoiceBrowserVoice(e.target.value)} disabled={!form.voiceEnabled}>
        <option value="">Device default</option>
        {voices.map((voice) => <option key={voice.key} value={voice.key}>{voice.label}</option>)}
        {missing && <option value={form.voiceBrowserVoice}>{form.voiceBrowserVoice} — not installed here</option>}
      </Select>
      {missing && (
        <span className="mt-1 block text-[11px] text-amber-700 dark:text-amber-300">
          This device does not have that voice, so replies use the device default.
        </span>
      )}
      {!missing && voices.length === 0 && (
        <span className="mt-1 block text-[11px] text-fg-faint">
          No device voices are loaded yet; they appear here once the browser reports them.
        </span>
      )}
    </Field>
  );
}

interface WhisperStatus {
  model: { state: "ready" | "downloading" | "failed" | "missing"; totalBytes: number; error?: string };
  runtime_installed: boolean;
  runtime_package: string;
  download_disabled: boolean;
}

/** One-time local model install for the Whisper engine (ADR-0123). */
function WhisperModelPanel() {
  const [status, setStatus] = useState<WhisperStatus | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [starting, setStarting] = useState(false);

  const load = useCallback(async () => {
    try {
      const res = await fetch("/api/v1/voice/whisper", { cache: "no-store" });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      setStatus(await res.json() as WhisperStatus);
      setError(null);
    } catch (err) {
      setError(errorMessage(err));
    }
  }, []);

  useEffect(() => { void load(); }, [load]);

  const downloading = status?.model.state === "downloading";
  useEffect(() => {
    if (!downloading) return;
    const timer = setInterval(() => void load(), 3_000);
    return () => clearInterval(timer);
  }, [downloading, load]);

  async function startDownload() {
    setStarting(true);
    try {
      await fetch("/api/v1/voice/whisper", { method: "POST" });
      await load();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setStarting(false);
    }
  }

  const size = status ? `${Math.round(status.model.totalBytes / 1_000_000)} MB` : "";
  const runtimeMissing = !!status && !status.runtime_installed;
  return (
    <div className="rounded-lg border border-border/50 bg-surface-muted/40 px-3 py-2 text-[11px] leading-snug">
      {error && <p className="text-rose-500">{error}</p>}
      {!error && !status && <p className="text-fg-faint">Checking the local Whisper model…</p>}
      {!error && status?.model.state === "ready" && (
        <p className="text-fg-subtle">Whisper model installed ({size}). Audio never leaves this machine.</p>
      )}
      {!error && downloading && (
        <p className="text-fg-subtle">Downloading the Whisper model ({size})… this continues in the background.</p>
      )}
      {!error && status && (status.model.state === "missing" || status.model.state === "failed") && (
        <>
          <p className="text-fg-subtle">
            {status.model.state === "failed" ? "Whisper model download failed" : "Whisper model is not installed"}
            {status.model.error ? `: ${status.model.error}` : "."}
          </p>
          <Button
            variant="secondary"
            size="xs"
            className="mt-2"
            onClick={startDownload}
            disabled={starting || status.download_disabled || runtimeMissing}
          >
            {starting ? "Starting…" : `Download ${size}`}
          </Button>
        </>
      )}
      {!error && runtimeMissing && (
        <p className="mt-1 text-amber-700 dark:text-amber-300">
          Whisper also needs the &quot;{status.runtime_package}&quot; runtime, which is not installed yet:
          Settings → Tools → Packages.
        </p>
      )}
    </div>
  );
}

function VoiceReadinessNotice({ provider, onOpenCredentials }: {
  provider: "Gemini" | "OpenRouter";
  onOpenCredentials: () => void;
}) {
  const integration = provider === "Gemini" ? "Google AI" : "OpenRouter";
  const credential = provider === "Gemini" ? "Google" : "OpenRouter";
  return (
    <div className="rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-[11px] text-amber-800 dark:text-amber-200 leading-snug">
      <p>{provider} spoken replies need the {integration} integration.</p>
      <p className="mt-1 text-amber-900/90 dark:text-amber-100/90">
        Add the {credential} key, or choose Browser voices as the text-to-speech engine to speak
        with this device&apos;s voices instead.
      </p>
      <div className="mt-2 flex flex-wrap gap-2">
        <button
          type="button"
          onClick={onOpenCredentials}
          className="rounded-md border border-amber-600/30 bg-white/50 px-2 py-1 text-[11px] font-medium text-amber-900 dark:bg-black/10 dark:text-amber-100"
        >
          Open Credentials
        </button>
      </div>
    </div>
  );
}
