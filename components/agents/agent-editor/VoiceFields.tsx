import { Field } from "@/components/ui/Field";
import { Checkbox } from "@/components/ui/Checkbox";
import { Button } from "@/components/ui/Button";
import { useCallback, useEffect, useState } from "react";
import { Select } from "@/components/ui/Select";
import { TextInput } from "@/components/ui/TextField";
import { GEMINI_STT_MODELS, GEMINI_TTS_MODELS, GEMINI_VOICES } from "@/lib/voice/constants";
import { isBrowserVoiceMissing, listBrowserVoices, type BrowserVoiceOption } from "@/lib/voice/tts/browser-voice";
import { STT_ENGINES, STT_ENGINE_INFO, sttEngineLabel, type SttEngine } from "@/lib/voice/stt/types";
import { TTS_ENGINES, TTS_ENGINE_INFO, type TtsEngine, type VoiceTtsFormat } from "@/lib/voice/tts/engine";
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

function VoiceTextInput({ label, value, onChange, placeholder, disabled }: {
  label: string;
  value: string;
  onChange: (value: string) => void;
  placeholder?: string;
  disabled: boolean;
}) {
  return (
    <Field label={label}>
      <TextInput
        value={value}
        onChange={(e) => onChange(e.target.value)}
        placeholder={placeholder}
        disabled={disabled}
        spellCheck={false}
        autoComplete="off"
      />
    </Field>
  );
}

function VoicePickers({ form }: { form: AgentEditorForm }) {
  const disabled = !form.voiceEnabled;
  return (
    <>
      <VoiceSelect
        label="Speech recognition engine"
        value={form.voiceSttEngine}
        onChange={(v) => form.setVoiceSttEngine(v as SttEngine)}
        disabled={disabled}
      >
        {STT_ENGINES.map((engine) => <option key={engine} value={engine}>{sttEngineLabel(engine)}</option>)}
      </VoiceSelect>
      <p className="text-[11px] text-fg-faint">
        Browser: free and instant, but Chromium/Safari only and weaker on technical terms.
        Chrome and Edge may send audio to the browser vendor&apos;s speech service.
        Whisper: runs locally on this machine after a one-time ~45 MB model download.
        Gemini: sends audio to Google and needs the Google integration.
        OpenRouter: sends audio to OpenRouter and needs the OpenRouter integration.
      </p>
      {form.voiceEnabled && form.voiceSttEngine === "whisper" && <WhisperModelPanel />}
      {form.voiceSttEngine === "gemini" && (
        <VoiceSelect label="Transcription model" value={form.voiceSttModel} onChange={form.setVoiceSttModel} disabled={disabled}>
          {GEMINI_STT_MODELS.map((m) => <option key={m.id} value={m.id}>{m.id} — {m.label}</option>)}
        </VoiceSelect>
      )}
      {form.voiceSttEngine === "openrouter" && (
        <VoiceTextInput
          label="OpenRouter transcription model"
          value={form.voiceOpenrouterSttModel}
          onChange={form.setVoiceOpenrouterSttModel}
          placeholder={STT_ENGINE_INFO.openrouter.defaultModel}
          disabled={disabled}
        />
      )}
      <VoiceSelect
        label="Text-to-speech engine"
        value={form.voiceTtsEngine}
        onChange={(v) => form.setVoiceTtsEngine(v as TtsEngine)}
        disabled={disabled}
      >
        {TTS_ENGINES.map((engine) => <option key={engine} value={engine}>{TTS_ENGINE_INFO[engine].label}</option>)}
      </VoiceSelect>
      {form.voiceTtsEngine === "gemini" && (
        <>
          <VoiceSelect label="TTS model" value={form.voiceModel} onChange={form.setVoiceModel} disabled={disabled}>
            {GEMINI_TTS_MODELS.map((m) => <option key={m.id} value={m.id}>{m.id} — {m.label}</option>)}
          </VoiceSelect>
          <VoiceSelect label="Voice" value={form.voiceName} onChange={form.setVoiceName} disabled={disabled}>
            {GEMINI_VOICES.map((v) => <option key={v.id} value={v.id}>{v.label}</option>)}
          </VoiceSelect>
        </>
      )}
      {form.voiceTtsEngine === "openrouter" && (
        <>
          <VoiceTextInput
            label="OpenRouter TTS model"
            value={form.voiceOpenrouterTtsModel}
            onChange={form.setVoiceOpenrouterTtsModel}
            placeholder={TTS_ENGINE_INFO.openrouter.defaultModel}
            disabled={disabled}
          />
          <VoiceTextInput
            label="OpenRouter voice"
            value={form.voiceOpenrouterVoice}
            onChange={form.setVoiceOpenrouterVoice}
            placeholder={TTS_ENGINE_INFO.openrouter.defaultVoice}
            disabled={disabled}
          />
          <VoiceSelect
            label="Audio format"
            value={form.voiceTtsFormat}
            onChange={(v) => form.setVoiceTtsFormat(v as VoiceTtsFormat)}
            disabled={disabled}
          >
            <option value="mp3">MP3 (smaller files)</option>
            <option value="wav">WAV (higher fidelity)</option>
          </VoiceSelect>
          <p className="text-[11px] text-fg-faint">
            Spoken replies and the agent&apos;s generate_voice tool use the selected model, voice,
            and format through OpenRouter.
          </p>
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
      <Checkbox checked={form.voiceAutoSpeak} onChange={(e) => form.setVoiceAutoSpeak(e.target.checked)} disabled={disabled}>
        <span className="text-xs text-fg-subtle">Auto-speak reply when I send a voice message</span>
      </Checkbox>
    </>
  );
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
