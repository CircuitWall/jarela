import type { SQLInputValue } from "node:sqlite";
import { getDb } from "@/lib/db";
import { withDbTransaction } from "@/lib/db/transaction";
import type { MbtiType } from "@/lib/agents/adaptive-persona-presets";
import { DEFAULT_PERSONA_STYLE } from "@/lib/agents/usage-profile";
import { USAGE_STRATEGIES } from "@/lib/agents/usage-strategy";
import type { UsageProfile } from "@/lib/agents/usage-profile";
import { deleteAdvertisement, notifyAdvertisementSourceChanged } from "@/lib/stores/agent-advertisements";
import { normalizeSttEngine, type SttEngine } from "@/lib/voice/stt/types";
import {
  normalizeTtsEngine,
  normalizeTtsFormat,
  resolveReplyTtsEngine,
  type TtsEngine,
  type VoiceTtsFormat,
} from "@/lib/voice/tts/engine";
import { parseJsonSafe } from "@/lib/utils/json";
import { isNonEmptyString, parseJsonArrayColumn, parseJsonObjectColumn, queryAll, queryOne, runSql } from "./sql";

const now = () => new Date().toISOString();

export type CitationStrictness = "off" | "informational" | "standard" | "strict";

export function parseCitationStrictness(value: unknown): CitationStrictness | null {
  return value === "off" || value === "informational" || value === "standard" || value === "strict" ? value : null;
}

export interface AgentConfigRow {
  usage_profile?: UsageProfile;
  id: string;
  name: string;
  icon: string | null;
  identity: string;
  instructions: string;
  tools: string;              // JSON string[]
  model_config_name: string | null;
  is_default: number;
  history_limit: number;        // 0 = unlimited
  history_window_hours: number; // 0 = no time bound
  hot_turn_limit?: number;      // 0 = token budget only
  warm_summary_limit: number;   // 0 = disable warm summaries
  never_reply: number;          // 1 = run the agent but don't auto-send replies via bridges
  adaptive_persona_enabled: number;  // 1 = use runtime mood/tone adaptation hints
  adaptive_persona_strength: number; // 0..100, how strongly to adapt to cues
  adaptive_empathy: number;          // 0..100, baseline empathetic tone
  adaptive_expressiveness: number;   // 0..100, restrained -> energetic
  adaptive_verbosity: number;        // 0..100, concise -> detailed
  adaptive_mbti: string;             // deprecated compatibility field; ignored by persona
  voice_enabled: number;             // 1 = expose mic/play UI for this agent
  voice_model: string;               // Gemini TTS model id
  voice_name: string;                // Gemini prebuilt voice name (Kore, Puck, …)
  voice_stt_model: string;           // Gemini multimodal model used for transcription
  voice_stt_engine: string;          // ADR-0131: 'gemini' | 'browser' | 'whisper' | 'openrouter'
  voice_tts_engine: string;          // ADR-0148: 'gemini' | 'openrouter' | 'browser'
  voice_openrouter_stt_model: string; // ADR-0148: OpenRouter transcription model id
  voice_openrouter_tts_model: string; // ADR-0148: OpenRouter speech model id
  voice_openrouter_voice: string;    // ADR-0148: OpenRouter speech voice name
  voice_tts_format: string;          // ADR-0148: 'mp3' | 'wav'
  voice_auto_speak: number;          // 1 = auto-play reply when user sent voice
  voice_browser_voice: string;       // ADR-0132: device voice key; '' = device default
  display_filters: string | null;    // JSON: Partial<DisplayFilters>; NULL = inherit defaults (ADR-0022)
  harness_id: string | null;         // ADR-0033: per-agent harness override; NULL = inherit global default
  delegate_targets: string | null;   // JSON string[] of agent ids this agent may delegate to; NULL/'[]' = none
  context_tier_proportions: string | null;
  anti_hallucination_mode: string | null;          // "off" | "regex" | "model"
  anti_hallucination_model_config: string | null;  // saved model config name
  citation_strictness: string;
  tool_credentials: string | null;
  router_policy: string | null;
  router_enabled: number | null;
  usage_strategy: string | null;
  created_at: string;
  updated_at: string;
}

export interface AgentTierProportions {
  hot: number;
  warm: number;
  facts: number;
}

export function getAgentTierProportions(row: AgentConfigRow): AgentTierProportions | null {
  const parsed = parseJsonObjectColumn(row.context_tier_proportions);
  if (!parsed) return null;
  const hot = Number(parsed.hot);
  const warm = Number(parsed.warm);
  const facts = Number(parsed.facts);
  if (![hot, warm, facts].every((n) => Number.isFinite(n) && n >= 0)) return null;
  if (hot + warm + facts <= 0) return null;
  return { hot, warm, facts };
}

export function listAgentConfigs(): AgentConfigRow[] {
  return queryAll<AgentConfigRow>(
    `SELECT a.*
     FROM agent_configs a
     LEFT JOIN (
       SELECT agent_id, MAX(updated_at) AS last_activity_at
       FROM threads
       GROUP BY agent_id
     ) latest ON latest.agent_id = a.id
     ORDER BY a.is_default DESC, COALESCE(latest.last_activity_at, a.created_at) DESC, a.id ASC`,
  );
}

export function getDefaultAgentConfig(): AgentConfigRow | null {
  return queryOne<AgentConfigRow>("SELECT * FROM agent_configs WHERE is_default=1 LIMIT 1");
}

export function getAgentConfig(id: string): AgentConfigRow | null {
  return queryOne<AgentConfigRow>("SELECT * FROM agent_configs WHERE id=?", id);
}

export interface UpsertAgentInput {
  usage_profile?: UsageProfile;
  id: string;
  name: string;
  icon?: string | null;
  identity: string;
  instructions: string;
  tools: string[];
  model_config_name?: string | null;
  is_default?: boolean;
  history_limit?: number;
  history_window_hours?: number;
  hot_turn_limit?: number;
  warm_summary_limit?: number;
  never_reply?: boolean;
  adaptive_persona_enabled?: boolean;
  adaptive_persona_strength?: number;
  adaptive_empathy?: number;
  adaptive_expressiveness?: number;
  adaptive_verbosity?: number;
  adaptive_mbti?: MbtiType;
  voice_enabled?: boolean;
  voice_model?: string;
  voice_name?: string;
  voice_stt_model?: string;
  voice_stt_engine?: SttEngine;
  voice_tts_engine?: TtsEngine;
  voice_openrouter_stt_model?: string;
  voice_openrouter_tts_model?: string;
  voice_openrouter_voice?: string;
  voice_tts_format?: VoiceTtsFormat;
  voice_auto_speak?: boolean;
  voice_browser_voice?: string;
  harness_id?: string | null;
  delegate_targets?: string[];
  context_tier_proportions?: AgentTierProportions | null;
  anti_hallucination_mode?: "off" | "regex" | "model" | null;
  anti_hallucination_model_config?: string | null;
  citation_strictness?: CitationStrictness;
  tool_credentials?: Record<string, string>;
  router_policy?: "cheap" | "fast" | "balanced" | "quality" | null;
  router_enabled?: boolean | null;
  usage_strategy?: "cost_saving" | "fast" | "balanced" | "high_reasoning" | null;
}

export function getAgentTools(cfg: Pick<AgentConfigRow, "tools"> | null | undefined): string[] {
  return parseJsonArrayColumn(cfg?.tools).filter(isNonEmptyString);
}

export function compareAndSetAgentTools(id: string, expected: string, tools: string[]): void {
  const updated = getDb().prepare("UPDATE agent_configs SET tools=?, updated_at=? WHERE id=? AND tools=?")
    .run(JSON.stringify([...new Set(tools)]), now(), id, expected);
  if (updated.changes !== 1) throw new Error("Agent permissions changed; request fresh review");
  if (expected !== JSON.stringify([...new Set(tools)])) notifyAdvertisementSourceChanged(id);
}

export function parseDelegateTargets(raw: string | null | undefined): string[] {
  return Array.from(new Set(parseJsonArrayColumn(raw).filter(isNonEmptyString)));
}

export function getAgentToolCredentials(
  cfg: Pick<AgentConfigRow, "tool_credentials"> | null | undefined,
): Record<string, string> {
  const parsed = parseJsonObjectColumn(cfg?.tool_credentials) ?? {};
  return Object.fromEntries(Object.entries(parsed).filter((entry): entry is [string, string] => isNonEmptyString(entry[1])));
}

export function upsertAgentConfig(input: UpsertAgentInput): AgentConfigRow {
  return withDbTransaction(() => upsertAgentConfigTransaction(input));
}

function resolveEnumOverride(
  incoming: string | null | undefined,
  existing: string | null | undefined,
  choices: readonly string[],
): string | null {
  if (incoming === undefined) return existing ?? null;
  return incoming !== null && choices.includes(incoming) ? incoming : null;
}

function resolveFlag(incoming: boolean | undefined, existing: number | undefined, fallback: number): number {
  if (incoming === undefined) return existing ?? fallback;
  return incoming ? 1 : 0;
}

function resolveAgentConfigValues(input: UpsertAgentInput, existing: AgentConfigRow | null, t: string) {
  const created_at = existing?.created_at ?? t;
  const mbti = input.adaptive_mbti ?? existing?.adaptive_mbti ?? "INTJ";
  const strength = input.adaptive_persona_strength ?? existing?.adaptive_persona_strength ?? DEFAULT_PERSONA_STYLE.strength;
  const empathy = input.adaptive_empathy ?? existing?.adaptive_empathy ?? DEFAULT_PERSONA_STYLE.empathy;
  const expressiveness = input.adaptive_expressiveness ?? existing?.adaptive_expressiveness ?? DEFAULT_PERSONA_STYLE.expressiveness;
  const verbosity = input.adaptive_verbosity ?? existing?.adaptive_verbosity ?? DEFAULT_PERSONA_STYLE.verbosity;
  const harnessId =
    input.harness_id === undefined
      ? (existing?.harness_id ?? null)
      : (input.harness_id && input.harness_id.length > 0 ? input.harness_id : null);
  const delegateTargets = input.delegate_targets === undefined
    ? (existing?.delegate_targets ?? null)
    : JSON.stringify(Array.from(new Set(input.delegate_targets.filter((id) => id && id !== input.id))));
  const tierProportions =
    input.context_tier_proportions === undefined
      ? (existing?.context_tier_proportions ?? null)
      : input.context_tier_proportions === null
        ? null
        : JSON.stringify({
            hot: Math.max(0, Number(input.context_tier_proportions.hot) || 0),
            warm: Math.max(0, Number(input.context_tier_proportions.warm) || 0),
            facts: Math.max(0, Number(input.context_tier_proportions.facts) || 0),
          });
  const antiHallucMode = resolveEnumOverride(
    input.anti_hallucination_mode, existing?.anti_hallucination_mode, ["off", "regex", "model"],
  );
  const antiHallucModel =
    input.anti_hallucination_model_config === undefined
      ? (existing?.anti_hallucination_model_config ?? null)
      : input.anti_hallucination_model_config && input.anti_hallucination_model_config.trim().length > 0
        ? input.anti_hallucination_model_config.trim()
        : null;
  const citationStrictness =
    input.citation_strictness === undefined
      ? (parseCitationStrictness(existing?.citation_strictness) ?? "standard")
      : (parseCitationStrictness(input.citation_strictness) ?? "off");
  const toolCredentials = serialiseToolCredentials(input.tool_credentials, existing?.tool_credentials ?? null);
  const routerPolicy = resolveEnumOverride(
    input.router_policy, existing?.router_policy, ["cheap", "fast", "balanced", "quality"],
  );
  const routerEnabled =
    input.router_enabled === undefined
      ? (existing?.router_enabled ?? null)
      : input.router_enabled === null
        ? null
        : (input.router_enabled ? 1 : 0);
  const usageStrategy = resolveEnumOverride(input.usage_strategy, existing?.usage_strategy, USAGE_STRATEGIES);
  const requestedWarmSummaryLimit = input.warm_summary_limit ?? existing?.warm_summary_limit ?? 50;
  const warmSummaryLimit = Number.isFinite(requestedWarmSummaryLimit)
    ? Math.max(0, Math.floor(requestedWarmSummaryLimit))
    : existing?.warm_summary_limit ?? 50;
  const sttEngine = normalizeSttEngine(input.voice_stt_engine ?? existing?.voice_stt_engine);
  const ttsEngine = normalizeTtsEngine(
    input.voice_tts_engine ?? existing?.voice_tts_engine ?? resolveReplyTtsEngine(sttEngine),
  );
  const ttsFormat = normalizeTtsFormat(input.voice_tts_format ?? existing?.voice_tts_format);
  const openrouterSttModel = resolveVoiceText(
    input.voice_openrouter_stt_model, existing?.voice_openrouter_stt_model, "openai/whisper-1");
  const openrouterTtsModel = resolveVoiceText(
    input.voice_openrouter_tts_model, existing?.voice_openrouter_tts_model, "google/gemini-2.5-flash-tts");
  const openrouterVoice = resolveVoiceText(
    input.voice_openrouter_voice, existing?.voice_openrouter_voice, "Kore");
  return {
    created_at, mbti, strength, empathy, expressiveness, verbosity,
    harnessId, delegateTargets, tierProportions, antiHallucMode, antiHallucModel,
    citationStrictness, toolCredentials, routerPolicy, routerEnabled, usageStrategy, warmSummaryLimit,
    sttEngine, ttsEngine, ttsFormat, openrouterSttModel, openrouterTtsModel, openrouterVoice,
  };
}

const VOICE_VALUE_MAX_LENGTH = 200;

/** Trim a voice model/name; whitespace-only input falls back, like voice_model/voice_name. */
function resolveVoiceText(incoming: string | undefined, existing: string | undefined, fallback: string): string {
  return (incoming ?? existing ?? "").trim().slice(0, VOICE_VALUE_MAX_LENGTH) || fallback;
}

function upsertAgentConfigTransaction(input: UpsertAgentInput): AgentConfigRow {
  const t = now();
  const existing = getAgentConfig(input.id);
  if (input.is_default) runSql("UPDATE agent_configs SET is_default=0");
  const v = resolveAgentConfigValues(input, existing, t);
  // Column names are this literal's fixed keys; every value is bound.
  const row: Record<string, SQLInputValue> = {
    id: input.id,
    name: input.name,
    icon: input.icon ?? null,
    identity: input.identity,
    instructions: input.instructions,
    tools: JSON.stringify(input.tools),
    model_config_name: input.model_config_name ?? null,
    is_default: input.is_default ? 1 : (existing?.is_default ?? 0),
    history_limit: input.history_limit ?? existing?.history_limit ?? 50,
    history_window_hours: input.history_window_hours ?? existing?.history_window_hours ?? 8,
    warm_summary_limit: v.warmSummaryLimit,
    never_reply: resolveFlag(input.never_reply, existing?.never_reply, 0),
    hot_turn_limit: Math.max(0, Math.floor(input.hot_turn_limit ?? existing?.hot_turn_limit ?? 12)),
    adaptive_persona_enabled: resolveFlag(input.adaptive_persona_enabled, existing?.adaptive_persona_enabled, 0),
    adaptive_persona_strength: clampPercent(v.strength, existing?.adaptive_persona_strength ?? 50),
    adaptive_empathy: clampPercent(v.empathy, existing?.adaptive_empathy ?? 50),
    adaptive_expressiveness: clampPercent(v.expressiveness, existing?.adaptive_expressiveness ?? 50),
    adaptive_verbosity: clampPercent(v.verbosity, existing?.adaptive_verbosity ?? 50),
    adaptive_mbti: v.mbti,
    voice_enabled: resolveFlag(input.voice_enabled, existing?.voice_enabled, 0),
    voice_model: (input.voice_model ?? existing?.voice_model ?? "gemini-2.5-flash-preview-tts").trim() ||
      "gemini-2.5-flash-preview-tts",
    voice_name: (input.voice_name ?? existing?.voice_name ?? "Kore").trim() || "Kore",
    voice_stt_model: (input.voice_stt_model ?? existing?.voice_stt_model ?? "gemini-2.5-flash").trim() || "gemini-2.5-flash",
    voice_stt_engine: v.sttEngine,
    voice_tts_engine: v.ttsEngine,
    voice_openrouter_stt_model: v.openrouterSttModel,
    voice_openrouter_tts_model: v.openrouterTtsModel,
    voice_openrouter_voice: v.openrouterVoice,
    voice_tts_format: v.ttsFormat,
    voice_auto_speak: resolveFlag(input.voice_auto_speak, existing?.voice_auto_speak, 1),
    voice_browser_voice: (input.voice_browser_voice ?? existing?.voice_browser_voice ?? "").trim().slice(0, 200),
    harness_id: v.harnessId,
    delegate_targets: v.delegateTargets,
    context_tier_proportions: v.tierProportions,
    anti_hallucination_mode: v.antiHallucMode,
    anti_hallucination_model_config: v.antiHallucModel,
    citation_strictness: v.citationStrictness,
    tool_credentials: v.toolCredentials,
    router_policy: v.routerPolicy,
    router_enabled: v.routerEnabled,
    usage_strategy: v.usageStrategy,
    usage_profile: input.usage_profile ?? existing?.usage_profile ?? "custom",
    display_filters: existing?.display_filters ?? null,
    created_at: v.created_at,
    updated_at: t,
  };
  const columns = Object.keys(row);
  runSql(
    `INSERT OR REPLACE INTO agent_configs (${columns.join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`,
    ...Object.values(row),
  );
  const saved = getAgentConfig(input.id)!;
  if (!existing || ["name", "identity", "instructions", "tools"].some((key) =>
    saved[key as "name" | "identity" | "instructions" | "tools"] !== existing[key as "name" | "identity" | "instructions" | "tools"])) {
    notifyAdvertisementSourceChanged(input.id);
  }
  return saved;
}

function clampPercent(next: number | undefined, fallback: number): number {
  const n = Number.isFinite(next) ? Number(next) : fallback;
  return Math.max(0, Math.min(100, Math.round(n)));
}

function serialiseToolCredentials(
  input: Record<string, string> | undefined,
  existing: string | null,
): string | null {
  if (input === undefined) return existing;
  const cleaned = Object.entries(input).filter(([k, v]) => isNonEmptyString(k) && isNonEmptyString(v));
  return cleaned.length === 0 ? null : JSON.stringify(Object.fromEntries(cleaned));
}

export function removeToolsFromAgentConfigs(names: readonly string[]): number {
  const removed = new Set(names.filter((name) => typeof name === "string" && name.trim().length > 0));
  if (removed.size === 0) return 0;
  return withDbTransaction(() => {
    const rows = queryAll<Pick<AgentConfigRow, "id" | "tools" | "tool_credentials">>("SELECT id, tools, tool_credentials FROM agent_configs");
    const update = getDb().prepare("UPDATE agent_configs SET tools=?, tool_credentials=?, updated_at=? WHERE id=?");
    const t = now();
    let changed = 0;
    for (const row of rows) {
      const tools = getAgentTools(row);
      const nextTools = tools.filter((tool) => !removed.has(tool));
      const toolsChanged = nextTools.length !== tools.length;
      const credentials = getAgentToolCredentials(row);
      const nextCredentials: Record<string, string> = Object.fromEntries(
        Object.entries(credentials).filter(([tool]) => !removed.has(tool)),
      );
      const credentialsChanged = Object.keys(nextCredentials).length !== Object.keys(credentials).length;
      if (!toolsChanged && !credentialsChanged) continue;
      const nextCredentialsJson = Object.keys(nextCredentials).length === 0 ? null : JSON.stringify(nextCredentials);
      update.run(toolsChanged ? JSON.stringify(nextTools) : row.tools, credentialsChanged ? nextCredentialsJson : row.tool_credentials, t, row.id);
      if (toolsChanged) notifyAdvertisementSourceChanged(row.id);
      changed += 1;
    }
    return changed;
  });
}

export function repairDanglingDelegateTargets(): { agents: number; targets: number } {
  return withDbTransaction(() => {
    const rows = queryAll<Pick<AgentConfigRow, "id" | "delegate_targets">>("SELECT id, delegate_targets FROM agent_configs");
    const existing = new Set(rows.map((row) => row.id));
    const update = getDb().prepare("UPDATE agent_configs SET delegate_targets=?, updated_at=? WHERE id=?");
    const t = now();
    let agents = 0;
    let targets = 0;
    for (const row of rows) {
      const current = parseDelegateTargets(row.delegate_targets);
      const kept = current.filter((target) => existing.has(target));
      if (kept.length === current.length) continue;
      update.run(JSON.stringify(kept), t, row.id);
      agents += 1;
      targets += current.length - kept.length;
    }
    return { agents, targets };
  });
}

export function deleteAgentConfig(id: string): boolean {
  return withDbTransaction(() => {
    if (runSql("DELETE FROM agent_configs WHERE id=?", id) === 0) return false;
    deleteAdvertisement(id);
    notifyAdvertisementSourceChanged(id);
    const rows = queryAll<Pick<AgentConfigRow, "id" | "delegate_targets">>(
      "SELECT id, delegate_targets FROM agent_configs WHERE delegate_targets IS NOT NULL");
    const update = getDb().prepare("UPDATE agent_configs SET delegate_targets=?, updated_at=? WHERE id=?");
    const t = now();
    for (const row of rows) {
      const targets = parseDelegateTargets(row.delegate_targets);
      if (!targets.includes(id)) continue;
      update.run(JSON.stringify(targets.filter((target) => target !== id)), t, row.id);
    }
    return true;
  });
}

export function generateAgentId(name: string): string {
  const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40);
  const suffix = Math.random().toString(36).slice(2, 6);
  return slug ? `${slug}-${suffix}` : `agent-${suffix}`;
}

const DUPLICATE_RESET_COLUMNS = new Set(["id", "name", "is_default", "created_at", "updated_at"]);

export function duplicateAgentConfig(sourceId: string, name?: string): AgentConfigRow | null {
  return withDbTransaction(() => {
    const source = getAgentConfig(sourceId);
    if (!source) return null;
    const db = getDb();
    const newName = name?.trim() || `${source.name} (copy)`;
    let id = generateAgentId(newName);
    while (getAgentConfig(id)) id = generateAgentId(newName);
    const columns = (db.prepare("PRAGMA table_info(agent_configs)").all() as Array<{ name: string }>)
      .map((c) => c.name)
      .filter((c) => !DUPLICATE_RESET_COLUMNS.has(c))
      .map((c) => `"${c.replace(/"/g, '""')}"`)
      .join(", ");
    const t = now();
    db.prepare(
      `INSERT INTO agent_configs (id, name, is_default, created_at, updated_at, ${columns})
       SELECT ?, ?, 0, ?, ?, ${columns} FROM agent_configs WHERE id = ?`,
    ).run(id, newName, t, t, sourceId);
    notifyAdvertisementSourceChanged(id);
    return getAgentConfig(id);
  });
}

export const DISPLAY_FILTER_KEYS = [
  "scheduled_task", "watcher", "bridge", "extension", "page_capture", "synthetic", "tool_use", "thinking",
] as const;
export type DisplayFilterKey = (typeof DISPLAY_FILTER_KEYS)[number];
export type DisplayFilters = Record<DisplayFilterKey, boolean>;

export const DISPLAY_FILTER_DEFAULTS = Object.fromEntries(DISPLAY_FILTER_KEYS.map((key) => [key, true])) as DisplayFilters;

function parseDisplayFilters(raw: string | null | undefined): DisplayFilters {
  return { ...DISPLAY_FILTER_DEFAULTS, ...(raw ? parseJsonSafe<Partial<DisplayFilters>>(raw) : undefined) };
}

export function getAgentDisplayFilters(id: string): DisplayFilters | null {
  const row = getAgentConfig(id);
  return row ? parseDisplayFilters(row.display_filters) : null;
}

export function updateAgentDisplayFilters(
  id: string,
  patch: Partial<DisplayFilters> | null,
): DisplayFilters | null {
  const row = getAgentConfig(id);
  if (!row) return null;
  if (patch === null) {
    runSql("UPDATE agent_configs SET display_filters=NULL, updated_at=? WHERE id=?", now(), id);
    return { ...DISPLAY_FILTER_DEFAULTS };
  }
  const next = parseDisplayFilters(row.display_filters);
  for (const k of DISPLAY_FILTER_KEYS) {
    if (k in patch && typeof patch[k] === "boolean") next[k] = patch[k] as boolean;
  }
  runSql("UPDATE agent_configs SET display_filters=?, updated_at=? WHERE id=?", JSON.stringify(next), now(), id);
  return next;
}
