import type { SQLInputValue } from "node:sqlite";
import { getDb } from "@/lib/db";
import { withDbTransaction } from "@/lib/db/transaction";
import type { MbtiType } from "@/lib/agents/adaptive-persona-presets";
import { DEFAULT_PERSONA_STYLE } from "@/lib/agents/usage-profile";
import { USAGE_STRATEGIES } from "@/lib/agents/usage-strategy";
import type { UsageProfile } from "@/lib/agents/usage-profile";
import { deleteAdvertisement, notifyAdvertisementSourceChanged } from "@/lib/stores/agent-advertisements";
import { normalizeSttEngine, type SttEngine } from "@/lib/voice/stt/types";
import { parseJsonSafe } from "@/lib/utils/json";
import { isNonEmptyString, parseJsonArrayColumn, parseJsonObjectColumn, queryAll, queryOne, runSql } from "./sql";

const now = () => new Date().toISOString();

export type CitationStrictness = "off" | "informational" | "standard" | "strict";

/** Coerce arbitrary input (DB row TEXT, API body, undefined) to the enum.
 *  Returns `null` for null/undefined/unknown values so callers can default. */
export function parseCitationStrictness(value: unknown): CitationStrictness | null {
  if (value === "off" || value === "informational" || value === "standard" || value === "strict") {
    return value;
  }
  return null;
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
  voice_stt_engine: string;          // ADR-0131: 'gemini' | 'browser' | 'whisper'
  voice_auto_speak: number;          // 1 = auto-play reply when user sent voice
  voice_browser_voice: string;       // ADR-0132: device voice key; '' = device default
  display_filters: string | null;    // JSON: Partial<DisplayFilters>; NULL = inherit defaults (ADR-0022)
  harness_id: string | null;         // ADR-0033: per-agent harness override; NULL = inherit global default
  delegate_targets: string | null;   // JSON string[] of agent ids this agent may delegate to; NULL/'[]' = none
  // ADR-0043. JSON-encoded `{ hot, warm, facts }` — any positive numbers; the
  // backend divides by sum so the UI can ship raw weights and never has to
  // reconcile to 100. NULL = inherit the model config's value.
  context_tier_proportions: string | null;
  // Per-agent override of the read/write action-claim check mode/model.
  // NULL on either column = inherit the global JARELA_HALLUCINATION_DETECTOR_*
  // env knob.
  anti_hallucination_mode: string | null;          // "off" | "regex" | "model"
  anti_hallucination_model_config: string | null;  // saved model config name
  // Citation strictness: 'off' | 'informational' | 'standard' | 'strict'.
  //   off           - no checker, no system-prompt directive
  //   informational - checker runs and surfaces references; agent NOT nudged
  //                   to cite
  //   standard      - agent nudged to cite KEY (load-bearing) claims with [N]
  //   strict        - agent must cite EVERY factual claim
  // The citation audit shares the action check's model call and runs only
  // when the resolved action-check mode is model.
  citation_strictness: string;
  // Per-agent override of which credential each tool uses when more than one
  // is configured for the tool's integration. JSON-encoded
  // `{ [toolName]: credentialId }`. NULL/blank = no overrides (every tool
  // resolves via the integration's default credential, preserving the
  // legacy single-instance behaviour).
  tool_credentials: string | null;
  // Legacy per-agent router fields retained for stored-config compatibility.
  // usage_strategy is authoritative at runtime.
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

/**
 * Parse the JSON-encoded per-agent override of context tier proportions.
 * Returns `null` for NULL, blank, malformed JSON, or any payload that
 * doesn't have three finite non-negative numeric fields. Callers fall
 * back to the model config's value (or built-in defaults) on null.
 */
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
  // Default agent always first; then by each agent's latest activity.
  // `threads.updated_at` is bumped on every turn (touchThread), so aggregating
  // message history here was a full scan of `messages` (1.9s measured) to
  // derive a fact the threads table already stores.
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
  /** ADR-0131 voice input engine; omit to keep the row's value. */
  voice_stt_engine?: SttEngine;
  voice_auto_speak?: boolean;
  /** ADR-0132 device voice key; '' (or omit) = the device default. */
  voice_browser_voice?: string;
  harness_id?: string | null;
  delegate_targets?: string[];
  // ADR-0043. Pass `null` to clear the override and inherit from the model.
  // Pass `undefined` to keep whatever's already on the row (PATCH semantics).
  context_tier_proportions?: AgentTierProportions | null;
  // Per-agent action-claim check override. `null` = clear the override
  // (inherit env). `undefined` = keep existing.
  anti_hallucination_mode?: "off" | "regex" | "model" | null;
  anti_hallucination_model_config?: string | null;
  // Citation strictness ('off' | 'informational' | 'standard' | 'strict').
  // `undefined` = keep existing.
  citation_strictness?: CitationStrictness;
  // Per-tool credential overrides (`{ toolName: credentialId }`). `undefined`
  // = keep existing. An empty object clears every override; missing keys
  // fall back to the integration's default credential at call time.
  tool_credentials?: Record<string, string>;
  // Deprecated legacy router field; usage_strategy is authoritative at runtime.
  router_policy?: "cheap" | "fast" | "balanced" | "quality" | null;
  // Deprecated legacy router field; usage_strategy is authoritative at runtime.
  router_enabled?: boolean | null;
  usage_strategy?: "cost_saving" | "fast" | "balanced" | "high_reasoning" | null;
}

/**
 * Parse the agent's tool allowlist (`tools` column, stored as a JSON string).
 * Returns an empty array on NULL/blank/malformed JSON — same defensive shape
 * as parseDelegateTargets. Callers that previously did `JSON.parse(cfg.tools)`
 * inline should switch to this getter so the serialization contract stays
 * owned by this store.
 */
export function getAgentTools(cfg: Pick<AgentConfigRow, "tools"> | null | undefined): string[] {
  return parseJsonArrayColumn(cfg?.tools).filter(isNonEmptyString);
}

export function compareAndSetAgentTools(id: string, expected: string, tools: string[]): void {
  const updated = getDb().prepare("UPDATE agent_configs SET tools=?, updated_at=? WHERE id=? AND tools=?")
    .run(JSON.stringify([...new Set(tools)]), now(), id, expected);
  if (updated.changes !== 1) throw new Error("Agent permissions changed; request fresh review");
  if (expected !== JSON.stringify([...new Set(tools)])) notifyAdvertisementSourceChanged(id);
}

/**
 * Parse the JSON-encoded delegate whitelist into a deduped string[]. Returns
 * an empty array for NULL, blank, or malformed JSON (delegation is opt-in).
 */
export function parseDelegateTargets(raw: string | null | undefined): string[] {
  return Array.from(new Set(parseJsonArrayColumn(raw).filter(isNonEmptyString)));
}

/**
 * Parse the per-agent `{ toolName: credentialId }` override map stored in
 * the `tool_credentials` column. Returns an empty record on NULL / blank /
 * malformed JSON / non-string entries so downstream code can treat the
 * result as a plain lookup without further validation.
 */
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

/** Boolean column: `undefined` keeps the stored value (PATCH semantics). */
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
  // harness_id: explicit `undefined` means "keep existing"; explicit `null`
  // means "use the global default". Empty string is normalised to null too,
  // matching how the AgentEditor sends "" for the inherit option.
  const harnessId =
    input.harness_id === undefined
      ? (existing?.harness_id ?? null)
      : (input.harness_id && input.harness_id.length > 0 ? input.harness_id : null);
  // delegate_targets: undefined = keep existing; explicit empty array clears.
  const delegateTargets = input.delegate_targets === undefined
    ? (existing?.delegate_targets ?? null)
    : JSON.stringify(Array.from(new Set(input.delegate_targets.filter((id) => id && id !== input.id))));
  // context_tier_proportions: undefined = keep existing; null = clear and
  // inherit from the model; object = serialise as JSON. Negative values are
  // clamped to 0 so the upsert can't poison the column with bad data.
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
  // Anti-hallucination override: `undefined` keeps existing; `null` clears
  // the override (inherits env). Empty-string model is normalised to null
  // so the editor can ship "" for the inherit option.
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
  // ADR-0131: unknown values fall back to the pre-existing Gemini path rather
  // than failing the whole upsert.
  const sttEngine = normalizeSttEngine(input.voice_stt_engine ?? existing?.voice_stt_engine);
  return {
    created_at, mbti, strength, empathy, expressiveness, verbosity,
    harnessId, delegateTargets, tierProportions, antiHallucMode, antiHallucModel,
    citationStrictness, toolCredentials, routerPolicy, routerEnabled, usageStrategy, warmSummaryLimit,
    sttEngine,
  };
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
  const cleaned: Record<string, string> = {};
  for (const [k, v] of Object.entries(input)) {
    if (typeof k === "string" && k.length > 0 && typeof v === "string" && v.length > 0) {
      cleaned[k] = v;
    }
  }
  if (Object.keys(cleaned).length === 0) return null;
  return JSON.stringify(cleaned);
}


/**
 * Remove deleted tool ids from every agent's allowlist and per-tool credential
 * overrides in one transaction. Blank ids and ids no agent references are
 * ignored; the return value counts agent rows whose stored config changed.
 * Empty (or blank-only) input is a no-op that does not touch the database.
 */
export function removeToolsFromAgentConfigs(names: readonly string[]): number {
  const removed = new Set(names.filter((name) => typeof name === "string" && name.trim().length > 0));
  if (removed.size === 0) return 0;
  return withDbTransaction(() => {
    const db = getDb();
    const rows = db
      .prepare("SELECT id, tools, tool_credentials FROM agent_configs")
      .all() as Array<Pick<AgentConfigRow, "id" | "tools" | "tool_credentials">>;
    const update = db.prepare("UPDATE agent_configs SET tools=?, tool_credentials=?, updated_at=? WHERE id=?");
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
      update.run(
        toolsChanged ? JSON.stringify(nextTools) : row.tools,
        credentialsChanged
          ? (Object.keys(nextCredentials).length === 0 ? null : JSON.stringify(nextCredentials))
          : row.tool_credentials,
        t,
        row.id,
      );
      if (toolsChanged) notifyAdvertisementSourceChanged(row.id);
      changed += 1;
    }
    return changed;
  });
}

/**
 * Drop `delegate_targets` entries that do not name an existing agent row.
 * Runs at launch so a deleted agent cannot linger in a surviving agent's
 * delegation allowlist. Idempotent: a second call finds nothing to repair.
 * Returns the number of agent rows changed and the number of ids removed.
 */
export function repairDanglingDelegateTargets(): { agents: number; targets: number } {
  return withDbTransaction(() => {
    const db = getDb();
    const rows = db
      .prepare("SELECT id, delegate_targets FROM agent_configs")
      .all() as Array<Pick<AgentConfigRow, "id" | "delegate_targets">>;
    const existing = new Set(rows.map((row) => row.id));
    const update = db.prepare("UPDATE agent_configs SET delegate_targets=?, updated_at=? WHERE id=?");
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
    const db = getDb();
    if (runSql("DELETE FROM agent_configs WHERE id=?", id) === 0) return false;
    deleteAdvertisement(id);
    notifyAdvertisementSourceChanged(id);
    // Strip the deleted id from surviving agents' delegate allowlists so a
    // stale target cannot be selected for delegation.
    const rows = db
      .prepare("SELECT id, delegate_targets FROM agent_configs WHERE delegate_targets IS NOT NULL")
      .all() as Array<Pick<AgentConfigRow, "id" | "delegate_targets">>;
    const update = db.prepare("UPDATE agent_configs SET delegate_targets=?, updated_at=? WHERE id=?");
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
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40);
  const suffix = Math.random().toString(36).slice(2, 6);
  return slug ? `${slug}-${suffix}` : `agent-${suffix}`;
}

const DUPLICATE_RESET_COLUMNS = new Set(["id", "name", "is_default", "created_at", "updated_at"]);

/**
 * Copy an agent's full configuration into a new, non-default agent so the
 * user can reuse a tuned setup as a starting point. Columns are discovered
 * from the table so settings added later are copied too. Conversation state
 * (threads, messages) is never copied. Returns null if the source is missing.
 */
export function duplicateAgentConfig(sourceId: string, name?: string): AgentConfigRow | null {
  return withDbTransaction(() => {
    const source = getAgentConfig(sourceId);
    if (!source) return null;
    const db = getDb();
    const newName = name?.trim() || `${source.name} (copy)`;
    let id = generateAgentId(newName);
    // INSERT would fail on a collision, but never silently replace (unlike upsert).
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

// ── ADR-0022: per-agent message-channel display filters ─────────────────
// Canonical channel keys mirrored in `hooks/useMessageFilters.ts`. Kept
// in sync there by importing this constant — single source of truth.
export const DISPLAY_FILTER_KEYS = [
  "scheduled_task",
  "watcher",
  "bridge",
  "extension",
  "page_capture",
  "synthetic",
  "tool_use",
  "thinking",
] as const;
export type DisplayFilterKey = (typeof DISPLAY_FILTER_KEYS)[number];
export type DisplayFilters = Record<DisplayFilterKey, boolean>;

export const DISPLAY_FILTER_DEFAULTS: DisplayFilters = {
  scheduled_task: true,
  watcher: true,
  bridge: true,
  extension: true,
  page_capture: true,
  synthetic: true,
  tool_use: true,
  thinking: true,
};

function parseDisplayFilters(raw: string | null | undefined): DisplayFilters {
  // Merge over defaults so newly-added channels stay visible on old rows.
  return { ...DISPLAY_FILTER_DEFAULTS, ...(raw ? parseJsonSafe<Partial<DisplayFilters>>(raw) : undefined) };
}

export function getAgentDisplayFilters(id: string): DisplayFilters | null {
  const row = getAgentConfig(id);
  if (!row) return null;
  return parseDisplayFilters(row.display_filters);
}

/**
 * Merge a partial filter map into the agent's stored prefs. Pass `null` to
 * reset to defaults (clears the column). Safe against concurrent toggles
 * from multiple browser tabs because the merge happens server-side.
 */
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
  const current = parseDisplayFilters(row.display_filters);
  const next: DisplayFilters = { ...current };
  for (const k of DISPLAY_FILTER_KEYS) {
    if (k in patch && typeof patch[k] === "boolean") next[k] = patch[k] as boolean;
  }
  runSql("UPDATE agent_configs SET display_filters=?, updated_at=? WHERE id=?", JSON.stringify(next), now(), id);
  return next;
}
