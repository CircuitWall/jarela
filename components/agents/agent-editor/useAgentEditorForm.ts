import { useEffect, useRef, useState } from "react";
import { DEFAULT_HOT_TURN_LIMIT, type AgentConfig, type AgentConfigIn } from "@/api/types";
import { useTools } from "@/hooks/useTools";
import { useIconFile } from "@/hooks/useIconFile";
import { isBasicToolCategory } from "@/lib/tools/runtime/categories";
import type { UsageStrategy } from "@/lib/agents/usage-strategy";
import { DEFAULT_PERSONA_STYLE, USAGE_PROFILES, type UsageProfile } from "@/lib/agents/usage-profile";
import { useAgentExternalData } from "./useAgentExternalData";
import { useAgentToolHandlers } from "./useAgentToolHandlers";
import { STT_ENGINE_INFO, normalizeSttEngine, type SttEngine } from "@/lib/voice/stt/types";
import {
  TTS_ENGINE_INFO,
  normalizeTtsFormat,
  resolveReplyTtsEngine,
  type TtsEngine,
  type VoiceTtsFormat,
} from "@/lib/voice/tts/engine";

// ADR-0148 defaults; the agent store applies the same fallbacks when a value is blank.
const OPENROUTER_DEFAULTS = {
  sttModel: STT_ENGINE_INFO.openrouter.defaultModel ?? "openai/whisper-1",
  ttsModel: TTS_ENGINE_INFO.openrouter.defaultModel ?? "google/gemini-2.5-flash-tts",
  voice: TTS_ENGINE_INFO.openrouter.defaultVoice ?? "Kore",
} as const;

type TierOverride = { hot: number; warm: number; facts: number } | null;
type AntiHallucMode = "" | "off" | "regex" | "model";
type CitationStrictness = "off" | "informational" | "standard" | "strict";
// "" = inherit global policy, other values = per-agent override
type RouterPolicy = "" | "cheap" | "fast" | "balanced" | "quality";
// null = inherit global mode, true/false = per-agent force on/off
type RouterEnabled = boolean | null;
type UsageStrategyOverride = "" | UsageStrategy;

export type AgentEditorForm = ReturnType<typeof useAgentEditorForm>;

// Flat composition hook: each useState is an orthogonal form field.
export function useAgentEditorForm(agent: AgentConfig | undefined) {
  const { tools } = useTools();
  const iconInputRef = useRef<HTMLInputElement>(null);
  const [name, setName] = useState(agent?.name ?? "");
  const [icon, updateIcon] = useState<string | null>(agent?.icon ?? null);
  const { handleIconFile, setIcon, iconError } = useIconFile(updateIcon);
  const [identity, setIdentity] = useState(agent?.identity ?? "");
  const [instructions, setInstructions] = useState(agent?.instructions ?? "");
  const [usageProfile, setUsageProfile] = useState<UsageProfile>(agent?.usage_profile ?? "custom");
  const [isDefault, setIsDefault] = useState<boolean>(agent?.is_default ?? false);
  const [modelConfigName, setModelConfigName] = useState<string>(agent?.model_config_name ?? "");
  const [historyLimit, setHistoryLimit] = useState<number>(agent?.history_limit ?? 50);
  const [historyWindowHours, setHistoryWindowHours] = useState<number>(agent?.history_window_hours ?? 8);
  const [hotTurnLimit, setHotTurnLimit] = useState<number>(agent?.hot_turn_limit ?? DEFAULT_HOT_TURN_LIMIT);
  const [warmSummaryLimit, setWarmSummaryLimit] = useState<number>(agent?.warm_summary_limit ?? 50);
  const [selectedTools, setSelectedTools] = useState<string[]>(agent?.tools ?? []);
  const [toolCredentials, setToolCredentials] = useState<Record<string, string>>(agent?.tool_credentials ?? {});
  // `null` clears the override so the resolver falls back to the integration's default credential.
  const setToolCredentialFor = (toolName: string, credentialId: string | null) => {
    setToolCredentials((prev) => {
      const next = { ...prev };
      if (credentialId) next[toolName] = credentialId;
      else delete next[toolName];
      return next;
    });
  };
  const [delegateTargets, setDelegateTargets] = useState<string[]>(agent?.delegate_targets ?? []);
  const [harnessId, setHarnessId] = useState<string>(agent?.harness_id ?? "");
  const [antiHallucMode, setAntiHallucMode] = useState<AntiHallucMode>(agent?.anti_hallucination_mode ?? "");
  const [antiHallucModel, setAntiHallucModel] = useState<string>(agent?.anti_hallucination_model_config ?? "");
  const [citationStrictness, setCitationStrictness] = useState<CitationStrictness>(agent?.citation_strictness ?? "standard");
  // ADR-0043. `null` = inherit from the model until the user drags a handle.
  const [tierOverride, setTierOverride] = useState<TierOverride>(agent?.context_tier_proportions ?? null);
  const [adaptivePersonaEnabled, setAdaptivePersonaEnabled] = useState<boolean>(agent?.adaptive_persona_enabled ?? false);
  const [adaptiveStrength, setAdaptiveStrength] = useState(agent?.adaptive_persona_strength ?? DEFAULT_PERSONA_STYLE.strength);
  const [adaptiveEmpathy, setAdaptiveEmpathy] = useState(agent?.adaptive_empathy ?? DEFAULT_PERSONA_STYLE.empathy);
  const [adaptiveExpressiveness, setAdaptiveExpressiveness] = useState(agent?.adaptive_expressiveness ?? DEFAULT_PERSONA_STYLE.expressiveness);
  const [adaptiveVerbosity, setAdaptiveVerbosity] = useState(agent?.adaptive_verbosity ?? DEFAULT_PERSONA_STYLE.verbosity);
  const initialSttEngine = normalizeSttEngine(agent?.voice_stt_engine);
  const [voiceEnabled, setVoiceEnabled] = useState<boolean>(agent?.voice_enabled ?? false);
  const [voiceModel, setVoiceModel] = useState<string>(agent?.voice_model ?? "gemini-2.5-flash-preview-tts");
  const [voiceName, setVoiceName] = useState<string>(agent?.voice_name ?? "Kore");
  const [voiceSttModel, setVoiceSttModel] = useState<string>(agent?.voice_stt_model ?? "gemini-2.5-flash");
  const [voiceSttEngine, setVoiceSttEngine] = useState<SttEngine>(initialSttEngine);
  // Explicit engine wins; agents saved before ADR-0148 infer it from their STT engine.
  const [voiceTtsEngine, setVoiceTtsEngine] = useState<TtsEngine>(
    resolveReplyTtsEngine(initialSttEngine, agent?.voice_tts_engine),
  );
  const [voiceOpenrouterSttModel, setVoiceOpenrouterSttModel] = useState<string>(
    agent?.voice_openrouter_stt_model?.trim() || OPENROUTER_DEFAULTS.sttModel,
  );
  const [voiceOpenrouterTtsModel, setVoiceOpenrouterTtsModel] = useState<string>(
    agent?.voice_openrouter_tts_model?.trim() || OPENROUTER_DEFAULTS.ttsModel,
  );
  const [voiceOpenrouterVoice, setVoiceOpenrouterVoice] = useState<string>(
    agent?.voice_openrouter_voice?.trim() || OPENROUTER_DEFAULTS.voice,
  );
  const [voiceTtsFormat, setVoiceTtsFormat] = useState<VoiceTtsFormat>(
    normalizeTtsFormat(agent?.voice_tts_format),
  );
  const [voiceAutoSpeak, setVoiceAutoSpeak] = useState<boolean>(agent?.voice_auto_speak ?? true);
  const [voiceBrowserVoice, setVoiceBrowserVoice] = useState<string>(agent?.voice_browser_voice ?? "");
  const [routerPolicy, setRouterPolicy] = useState<RouterPolicy>(agent?.router_policy ?? "");
  const [routerEnabled, setRouterEnabled] = useState<RouterEnabled>(agent?.router_enabled ?? null);
  const [usageStrategy, setUsageStrategy] = useState<UsageStrategyOverride>(agent?.usage_strategy ?? "");
  function selectUsageProfile(value: UsageProfile) {
    if (value === usageProfile) return;
    setUsageProfile(value);
    const defaults = USAGE_PROFILES[value];
    if (defaults.style) {
      setAdaptivePersonaEnabled(true);
      setAdaptiveStrength(defaults.style.strength);
      setAdaptiveEmpathy(defaults.style.empathy);
      setAdaptiveExpressiveness(defaults.style.expressiveness);
      setAdaptiveVerbosity(defaults.style.verbosity);
      setCitationStrictness(defaults.citationStrictness);
    }
  }
  const external = useAgentExternalData(agent?.id);
  const handlers = useAgentToolHandlers(tools, setSelectedTools);
  useEffect(() => {
    const defaults = tools
      .filter((tool) => tool.status !== "disabled" && tool.status !== "unavailable" && isBasicToolCategory(tool.category))
      .map((tool) => tool.name);
    if (defaults.length === 0) return;
    setSelectedTools((prev) => {
      const next = new Set(prev);
      for (const name of defaults) next.add(name);
      return next.size === prev.length ? prev : [...next];
    });
  }, [tools]);
  const fields = {
    name, setName, icon, setIcon, identity, setIdentity, instructions, setInstructions,
    usageProfile, selectUsageProfile,
    isDefault, setIsDefault, iconInputRef, handleIconFile, iconError,
    modelConfigName, setModelConfigName,
    historyLimit, setHistoryLimit, historyWindowHours, setHistoryWindowHours,
    hotTurnLimit, setHotTurnLimit, warmSummaryLimit, setWarmSummaryLimit, tools, selectedTools,
    toolCredentials, setToolCredentialFor,
    delegateTargets, setDelegateTargets, harnessId, setHarnessId,
    antiHallucMode, setAntiHallucMode, antiHallucModel, setAntiHallucModel,
    citationStrictness, setCitationStrictness, tierOverride, setTierOverride,
    adaptivePersonaEnabled, setAdaptivePersonaEnabled,
    adaptiveStrength, setAdaptiveStrength, adaptiveEmpathy, setAdaptiveEmpathy,
    adaptiveExpressiveness, setAdaptiveExpressiveness, adaptiveVerbosity, setAdaptiveVerbosity,
    voiceEnabled, setVoiceEnabled, voiceModel, setVoiceModel,
    voiceName, setVoiceName, voiceSttModel, setVoiceSttModel,
    voiceSttEngine, setVoiceSttEngine,
    voiceTtsEngine, setVoiceTtsEngine,
    voiceOpenrouterSttModel, setVoiceOpenrouterSttModel,
    voiceOpenrouterTtsModel, setVoiceOpenrouterTtsModel,
    voiceOpenrouterVoice, setVoiceOpenrouterVoice,
    voiceTtsFormat, setVoiceTtsFormat,
    voiceAutoSpeak, setVoiceAutoSpeak,
    voiceBrowserVoice, setVoiceBrowserVoice,
    routerPolicy, setRouterPolicy, routerEnabled, setRouterEnabled,
    usageStrategy, setUsageStrategy,
  };
  return { ...fields, ...external, ...handlers, buildPayload: () => buildAgentPayload(fields) };
}

interface PayloadFields {
  usageProfile: UsageProfile;
  name: string; icon: string | null; identity: string; instructions: string;
  isDefault: boolean; modelConfigName: string;
  historyLimit: number; historyWindowHours: number; hotTurnLimit: number; warmSummaryLimit: number; selectedTools: string[];
  toolCredentials: Record<string, string>;
  delegateTargets: string[]; harnessId: string; tierOverride: TierOverride;
  antiHallucMode: AntiHallucMode; antiHallucModel: string;
  citationStrictness: CitationStrictness;
  adaptivePersonaEnabled: boolean;
  adaptiveStrength: number; adaptiveEmpathy: number;
  adaptiveExpressiveness: number; adaptiveVerbosity: number;
  voiceEnabled: boolean; voiceModel: string; voiceName: string;
  voiceSttModel: string; voiceSttEngine: SttEngine; voiceAutoSpeak: boolean;
  voiceBrowserVoice: string;
  voiceTtsEngine: TtsEngine; voiceTtsFormat: VoiceTtsFormat;
  voiceOpenrouterSttModel: string; voiceOpenrouterTtsModel: string; voiceOpenrouterVoice: string;
  routerPolicy: RouterPolicy; routerEnabled: RouterEnabled;
  usageStrategy: UsageStrategyOverride;
}

function buildAgentPayload(f: PayloadFields): AgentConfigIn {
  return {
    usage_profile: f.usageProfile,
    name: f.name.trim(),
    icon: f.icon ?? null,
    identity: f.identity.trim(),
    instructions: f.instructions.trim(),
    tools: f.selectedTools,
    model_config_name: f.modelConfigName || null,
    history_limit: Math.max(0, Math.floor(f.historyLimit)),
    history_window_hours: Math.max(0, Math.floor(f.historyWindowHours)),
    hot_turn_limit: Math.max(0, Math.floor(f.hotTurnLimit)),
    warm_summary_limit: Math.max(0, Math.floor(f.warmSummaryLimit)),
    is_default: f.isDefault,
    adaptive_persona_enabled: f.adaptivePersonaEnabled,
    adaptive_persona_strength: f.adaptiveStrength,
    adaptive_empathy: f.adaptiveEmpathy,
    adaptive_expressiveness: f.adaptiveExpressiveness,
    adaptive_verbosity: f.adaptiveVerbosity,
    voice_enabled: f.voiceEnabled,
    voice_model: f.voiceModel,
    voice_name: f.voiceName,
    voice_stt_model: f.voiceSttModel,
    voice_stt_engine: f.voiceSttEngine,
    voice_tts_engine: f.voiceTtsEngine,
    voice_openrouter_stt_model: f.voiceOpenrouterSttModel.trim() || OPENROUTER_DEFAULTS.sttModel,
    voice_openrouter_tts_model: f.voiceOpenrouterTtsModel.trim() || OPENROUTER_DEFAULTS.ttsModel,
    voice_openrouter_voice: f.voiceOpenrouterVoice.trim() || OPENROUTER_DEFAULTS.voice,
    voice_tts_format: f.voiceTtsFormat,
    voice_auto_speak: f.voiceAutoSpeak,
    voice_browser_voice: f.voiceBrowserVoice,
    harness_id: f.harnessId || null,
    delegate_targets: f.delegateTargets,
    context_tier_proportions: f.tierOverride,
    anti_hallucination_mode: f.antiHallucMode === "" ? null : f.antiHallucMode,
    anti_hallucination_model_config: f.antiHallucModel.trim() === "" ? null : f.antiHallucModel.trim(),
    citation_strictness: f.citationStrictness,
    // Drop overrides for tools the user has since disabled.
    tool_credentials: Object.fromEntries(Object.entries(f.toolCredentials).filter(([k]) => f.selectedTools.includes(k))),
    router_policy: f.routerPolicy === "" ? null : f.routerPolicy,
    router_enabled: f.routerEnabled,
    usage_strategy: f.usageStrategy === "" ? null : f.usageStrategy,
  };
}
