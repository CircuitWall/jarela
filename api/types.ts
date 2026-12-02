import type { UsageProfile } from "@/lib/agents/usage-profile";
import type { ModelCapabilities } from "@/lib/providers/capabilities";
import type { ModelMetadata } from "@/lib/stores/model-metadata";
import type { SttEngine } from "@/lib/voice/stt/types";
import type { DocumentSourceKind, DocumentSourceStats } from "./document-sources";
export type { DocumentSourceIn, DocumentSourceKind, DocumentSourcePatch, DocumentSourceStats } from "./document-sources";
export type {
  DocumentIndexAutoVacuum,
  DocumentIndexInventory,
  DocumentIndexLifecyclePatch,
  DocumentIndexLifecycleResponse,
  DocumentIndexLifecycleSettings,
  DocumentIndexMaintenanceAccepted,
  DocumentIndexMaintenanceAction,
  DocumentIndexMaintenanceStatus,
} from "./document-lifecycle";
export type {
  DreamKind,
  DreamReadiness,
  DreamRun,
  DreamRunStatus,
  DreamSkipReason,
  DreamTrigger,
  DreamTriggerResponse,
  DreamingAgentStatus,
  DreamingOverview,
  DreamingPatch,
  DreamingSettings,
  DreamingSettingsPatch,
} from "./dreaming";

export interface WorkflowRun {
  id: string;
  agentId: string;
  revision: string;
  version: number;
  workspace: string;
  owner: { pid: number; instanceId: string };
  phase: "ready" | "running" | "waiting" | "uncertain" | "completed" | "failed" | "cancelled";
  next: number;
  steps: Array<{
    id: string; attempts: number;
    status: "pending" | "running" | "waiting" | "done" | "failed" | "uncertain" | "cancelled";
    output?: unknown; evidence?: string;
    origin?: "tool" | "script" | "deterministic" | "model_generated" | "human";
  }>;
  error?: string;
  question?: { stepId: string; input: unknown; outputSchema: unknown; executionApproval: false };
  executionApproval?: { kind: "approval_required"; proposalId: string; requestId?: string };
}
export interface WorkflowCreate {
  agentId: string; definitionText: string; invocationJson?: string; workspace: string;
}
export type WorkflowMutation =
  | { action: "advance" | "cancel" | "reconcile"; agentId: string; version: number }
  | { action: "answer"; agentId: string; version: number; revision: string; stepId: string; answerJson: string };

export interface AgentInfo {
  id: string;
  name: string;
  description: string;
  icon: string | null;
}

export const DEFAULT_HOT_TURN_LIMIT = 12;

export interface AgentConfig {
  usage_profile?: UsageProfile;
  id: string;
  name: string;
  icon: string | null;
  identity: string;
  instructions: string;
  tools: string[];
  model_config_name: string | null;
  is_default: boolean;
  history_limit: number;
  history_window_hours: number;
  hot_turn_limit: number;
  warm_summary_limit: number;
  never_reply: boolean;
  adaptive_persona_enabled: boolean;
  adaptive_persona_strength: number;
  adaptive_empathy: number;
  adaptive_expressiveness: number;
  adaptive_verbosity: number;
  /** @deprecated Compatibility only; does not affect style or prompts. */
  adaptive_mbti: string;
  voice_enabled: boolean;
  voice_model: string;
  voice_name: string;
  voice_stt_model: string;
  /** ADR-0123 voice input engine. */
  voice_stt_engine: SttEngine;
  voice_auto_speak: boolean;
  /** ADR-0124 device voice key for Browser/Whisper replies; "" = device default. */
  voice_browser_voice: string;
  /**
   * Optional override for which behavioral harness wraps this agent's system
   * prompt. NULL = inherit the global default. Built-in IDs are prefixed
   * `builtin:`; user-created customs are prefixed `custom:`.
   */
  harness_id: string | null;
  /**
   * IDs of other agents this agent is allowed to hand subtasks to via the
   * built-in `delegate_to_agent` tool. Empty array (default) disables
   * delegation even if the tool itself is enabled.
   */
  delegate_targets: string[];
  /**
   * ADR-0043 — per-agent override of the hot/warm/facts split. Any positive
   * numbers; the backend divides by sum so the UI can ship raw weights and
   * never has to reconcile to 100. NULL/missing = inherit the model config's
   * value.
   */
  context_tier_proportions: { hot: number; warm: number; facts: number } | null;
  /**
   * Per-agent override of the read/write action-claim check mode.
   *   null      = inherit the global JARELA_HALLUCINATION_DETECTOR_MODE
   *   "off"     = no action-claim check (also respected by strict citation mode)
   *   "regex"   = fast, free pattern check for common unfinished-action wording
   *   "model"   = compare read/write claims with current tool evidence and up to
   *               two recent completed assistant turns and, when enabled,
   *               citation markers in one model call; heuristic, not proof
   */
  anti_hallucination_mode: "off" | "regex" | "model" | null;
  /**
   * Per-agent override of the action-claim check model.
   * Stores the `name` of a saved model config (see Models settings) — pick
   * a fast/cheap one (Haiku, gpt-4o-mini, gemini-flash). NULL = inherit the
   * global JARELA_HALLUCINATION_DETECTOR_MODEL.
   */
  anti_hallucination_model_config: string | null;
  /**
   * Citation strictness. Model-based auditing uses the action check's model call;
   * Regex and Off modes do not run a citation model audit. One of:
   *  - `off`           : no checker, no system-prompt directive
   *  - `informational` : checker runs and surfaces a references panel; the
   *                      agent is NOT asked to cite
   *  - `standard`      : agent nudged to cite KEY (load-bearing) claims
   *                      with `[N]` markers
   *  - `strict`        : agent must cite EVERY factual claim; uncited high-impact
   *                      claims can trigger a correction in model mode
   */
  citation_strictness: CitationStrictness;
  /**
   * Per-tool credential overrides (`{ toolName: credentialId }`). When a
   * tool's integration has multiple credentials configured, the resolver
   * picks the credential id pinned here for THIS tool. Missing keys fall
   * back to the integration's default credential.
   */
  tool_credentials: Record<string, string>;
  /** @deprecated Legacy field retained for compatibility; `usage_strategy` controls routing. */
  router_policy?: "cheap" | "fast" | "balanced" | "quality" | null;
  /** @deprecated Legacy field retained for compatibility; `usage_strategy` controls routing. */
  router_enabled?: boolean | null;
  /** Per-agent usage profile; null inherits JARELA_USAGE_STRATEGY. */
  usage_strategy?: "cost_saving" | "fast" | "balanced" | "high_reasoning" | null;
  created_at: string;
  updated_at: string;
}

/** Citation strictness enum exposed over the wire. Mirrors
 *  `lib/stores/agent-configs#CitationStrictness`. */
export type CitationStrictness = "off" | "informational" | "standard" | "strict";

export interface AgentConfigIn {
  usage_profile?: UsageProfile;
  name: string;
  icon?: string | null;
  identity?: string;
  instructions?: string;
  tools?: string[];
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
  /** @deprecated Compatibility only; does not apply style presets. */
  adaptive_mbti?: string;
  voice_enabled?: boolean;
  voice_model?: string;
  voice_name?: string;
  voice_stt_model?: string;
  voice_stt_engine?: SttEngine;
  voice_auto_speak?: boolean;
  voice_browser_voice?: string;
  harness_id?: string | null;
  delegate_targets?: string[];
  // null = clear and inherit from the model; undefined = leave as-is.
  context_tier_proportions?: { hot: number; warm: number; facts: number } | null;
  // null = clear override; undefined = leave as-is.
  anti_hallucination_mode?: "off" | "regex" | "model" | null;
  anti_hallucination_model_config?: string | null;
  // Independent citation strictness ('off' | 'informational' | 'standard' |
  // 'strict'). undefined = leave as-is.
  citation_strictness?: CitationStrictness;
  // Per-tool credential overrides. `undefined` = keep existing. An empty
  // object clears every override.
  tool_credentials?: Record<string, string>;
  // null = clear override (inherit global); undefined = keep existing.
  router_policy?: "cheap" | "fast" | "balanced" | "quality" | null;
  // null = clear override (inherit global); undefined = keep existing.
  router_enabled?: boolean | null;
  // null = inherit global strategy; undefined = leave as-is.
  usage_strategy?: "cost_saving" | "fast" | "balanced" | "high_reasoning" | null;
}

export interface ThreadSummary {
  thread_id: string;
  agent_id: string;
  title: string | null;
  created_at: string;
  updated_at: string;
  message_count: number;
}

export type VersionAdoptionStatus = "idle" | "pending" | "running" | "done" | "failed" | "dismissed" | "blocked_no_default_agent";
export type VersionAdoptionPhase = "impact_radius" | "adoption" | "complete" | null;
export type VersionAdoptionChecklistStatus = "pending" | "checking" | "done" | "needs_attention" | "skipped";
export type VersionAdoptionAction = "start" | "mark_done" | "dismiss" | "retry";

export interface VersionAdoptionChecklistItem {
  id: string;
  label: string;
  input: string;
  output: string;
  validation: string;
  status: VersionAdoptionChecklistStatus;
  validation_evidence?: string;
  attempts?: number;
  reason: string;
  affected_files: string[];
  action?: "read_skill" | "review_permissions" | "review_schedule" | "review_watcher" | "read_instructions" | "review_tools" | "review_api" | "review_persistence" | "review_release";
}

export interface VersionAdoptionState {
  current_version: string;
  previous_version: string | null;
  is_first_adoption: boolean;
  status: VersionAdoptionStatus;
  phase: VersionAdoptionPhase;
  default_agent_id: string | null;
  default_agent_name: string | null;
  adoption_thread_id: string | null;
  adoption_prompt: string | null;
  started_at: string | null;
  completed_at: string | null;
  dismissed_at: string | null;
  summary: string;
  checklist: VersionAdoptionChecklistItem[];
  stale_prompt_risks: string[];
  error: string | null;
}

export interface PersistedToolEvent {
  id: string;
  phase: "call" | "result";
  name: string;
  payload: unknown;
}

export interface Message {
  id: string;
  role: "user" | "assistant";
  content: string;
  created_at: string;
  transcript_status?: "in_progress" | "completed" | "interrupted" | "failed";
  status_reason?: string | null;
  // Server-assigned monotonic order (SQLite rowid). The canonical sort and
  // pagination-cursor key — created_at is wall-clock and can collide.
  // Absent on client-only optimistic bubbles that haven't been persisted yet.
  seq?: number;
  // Captured live during the run, persisted with the assistant message.
  // Lets the chat UI render historical tool invocations the same way it
  // renders live streaming ones.
  tool_events?: PersistedToolEvent[];
  // Optional classification tag. NULL/undefined = ordinary chat content.
  // Known values: 'scheduled_task' (scheduler firings), 'watcher'
  // (watcher-trigger firings, ADR-0027), 'bridge' (bridge adapter
  // traffic), 'synthetic' (page-capture / file-upload synthetic user
  // messages). The chat-panel filter toolbar lets the user toggle each
  // category on/off; persistence is the same regardless.
  category?: string | null;
  // Per-turn usage snapshot from message_usage (assistant turns only).
  // Lets the chat UI render a context-window utilisation bar without
  // re-querying. Absent for user turns and for assistant rows persisted
  // before message_usage existed.
  usage?: MessageUsage | null;
  // Auxiliary per-turn metadata. Currently carries the citation-checker
  // verdict when the agent's `citation_strictness` is not `off`. Absent on
  // legacy rows and on turns where no checker ran.
  metadata?: MessageMetadata | null;
  // Client-side only — never returned by the API. 'pending' = optimistic
  // bubble for a turn that is starting. 'sent' = the server accepted the run,
  // so the message is durable but the row hasn't been fetched back yet.
  // 'steering' = optimistic bubble handed to a run that is already streaming
  // (ADR-0080); it is not opening a turn, so it reads differently in the UI.
  // 'steering_uncertain' = the server outcome was ambiguous and needs
  // reconciliation; the message stays visible until server history confirms it.
  // 'confirmed' = received from and reconciled with the server. Absent means
  // the same as 'confirmed'.
  status?: 'pending' | 'sent' | 'steering' | 'steering_uncertain' | 'confirmed';
}

export interface CitationClaim {
  /** Short paraphrase of the claim the checker extracted from the turn. */
  text: string;
  /** Marker number the agent wrote in `[N]` next to the claim, if any. */
  marker?: number | null;
  /** URL or workspace-relative path the agent cited, if any. Resolved from
   *  the source manifest when `marker` is present; null when the agent
   *  attached no marker or the marker wasn't in the manifest. */
  link: string | null;
  /** true = marker present AND in this thread's source manifest. */
  verified: boolean;
  /** Short human-readable explanation; capped at ~120 chars. */
  reason: string;
}

export interface SourceManifestEntry {
  /** 1-based number shown to the agent and used as the inline `[N]` marker. */
  n: number;
  /** Short display label (hostname+path for URLs, the path itself for files). */
  label: string;
  /** Full URL or workspace-relative path the marker resolves to. */
  href: string;
}

/** Per-message tally of values the redaction layer held back from the
 *  LLM. Each entry is a coarse type bucket plus a count; original values
 *  are NEVER stored here — they live in the local checkpoint and never
 *  cross the trust boundary. The chat UI surfaces this as a shield
 *  indicator under the assistant bubble. ADR-0064. */
export interface RedactionSummaryEntry {
  /** Coarse type bucket: `anthropic_api_key`, `swedish_personnummer`,
   *  `iban`, `unknown_long_string`, etc. */
  type_hint: string;
  count: number;
}

export interface RouteDecisionMetadata {
  source: "pinned" | "agent_override" | "heuristic" | "default_fallback";
  model_config_name: string | null;
  route_class?: "simple-chat" | "factual" | "research" | "complex-reasoning" | "multimodal";
  policy?: "cheap" | "fast" | "balanced" | "quality";
  reason: string;
  candidates?: string[];
  duration_ms?: number;
  terminal?: "done" | "error";
  error_code?: string;
  retry_count?: number;
}

export interface MessageMetadata {
  /** Hide this transcript row from the chat window without removing it from model history. */
  hidden_from_chat?: boolean;
  /** The user turn arrived as a voice transcript, so the reply is shaped for listening. */
  voice_input?: boolean;
  citations?: {
    /** Model config name used as the checker. */
    checker_model: string;
    /** Per-claim verdicts. */
    claims: CitationClaim[];
    /** URLs/paths the agent cited but that aren't in the visited-source set. */
    unverified_links: string[];
    /** Numbered source manifest the agent saw at prompt time. The chat UI
     *  uses it to render inline `[N]` markers as clickable links. */
    sources?: SourceManifestEntry[];
  };
  /** Total values held back from the LLM during this turn (ADR-0064).
   *  Absent on legacy rows and on turns where nothing matched. */
  redaction_summary?: RedactionSummaryEntry[];
  /** Model-selection decision captured before the turn started. */
  routing?: RouteDecisionMetadata;
  /** Lifecycle and outcome for a background interaction rendered inline in chat. */
  automation_activity?: AutomationActivityMetadata;
  /** Identifies the external bridge conversation that owns this turn. */
  bridge_conversation?: {
    key: string;
    bridge_id: string;
    chat_id: string;
  };
  /** Counts only (never content) from the automatic semantic recall pass
   *  that ran on this turn's user message. Absent when recall found
   *  nothing or wasn't run (e.g. context_profile.include_recall=false). */
  memory_recall?: {
    memory_hits: number;
    message_hits: number;
  };
}

export type AutomationActivitySource = "scheduled_task" | "watcher" | "bridge";
export type AutomationActivityState = "queued" | "checking" | "complete";
export type AutomationActivityDisposition =
  | "action"
  | "no_action"
  | "needs_approval"
  | "failed"
  | "cancelled"
  | "expired";

export interface AutomationActivityMetadata {
  version: 1;
  source_kind: AutomationActivitySource;
  source_id: string;
  label: string;
  state: AutomationActivityState;
  disposition?: AutomationActivityDisposition;
  occurrence_count: number;
  first_at: string;
  last_at: string;
  detail?: string;
  preview?: string;
  error?: string;
  /** Present on a cancelled run: who stopped it (user Stop vs automatic). */
  cancel_actor?: "user" | "system";
  /** Human phrase for a system cancellation, e.g. why the app restarted. */
  cancel_reason?: string;
}

export interface MessageUsage {
  input_tokens: number;
  output_tokens: number;
  // Per-tier input-token breakdown + the budget cap each tier was given,
  // captured at history-window assembly time. NULL on legacy rows persisted
  // before ADR-0044 wired this up — the chat UI falls back to a proportional
  // visualisation in that case.
  hot_tokens: number | null;
  warm_tokens: number | null;
  facts_tokens: number | null;
  overhead_tokens: number | null;
  hot_budget_tokens: number | null;
  warm_budget_tokens: number | null;
  facts_budget_tokens: number | null;
  context_window_tokens: number | null;
  // Anthropic prompt-cache breakdown (ADR-0062). Disjoint from
  // `input_tokens`: Anthropic returns fresh-input separate from cache
  // reads/writes, and total billable input = sum of the three. NULL on
  // rows persisted before cache plumbing landed; 0 on Anthropic turns
  // where caching didn't fire. Non-Anthropic providers leave both NULL
  // until they grow the equivalent breakdown.
  cache_creation_input_tokens: number | null;
  cache_read_input_tokens: number | null;
  // Thinking/reasoning tokens (Gemini + OpenAI). Included in output_tokens
  // for billing; surfaced separately so the UI can show the breakdown.
  thinking_tokens: number | null;
  cost_usd: number | null;
}

export interface ThreadMetadata extends ThreadSummary {
  // Effective context-window size (in tokens) for this thread's current
  // agent + model config. Used by the chat UI to scale the per-turn
  // context-usage bar against the same cap the agent applies at run time.
  context_window_tokens?: number | null;
  // ADR-0135 — when dreaming is enabled for this agent, the server owns idle
  // compaction and the client must not show the old 3-hour question prompt.
  dreaming_enabled?: boolean;
  // ADR-0042 — explicit context boundary + cached warm summary. NULL on
  // threads with no pin (the agent's history_window_hours default applies).
  // The summary is fresh iff `warm_summary_before_seq === hot_since_seq`; the
  // timestamp values below are display metadata only.
  hot_since?: string | null;
  hot_since_seq?: number | null;
  warm_summary?: string | null;
  warm_summary_before?: string | null;
  warm_summary_before_seq?: number | null;
  warm_summary_computed_at?: string | null;
  // Compaction stats — drive the boundary chip's "N msgs · old → new chars"
  // readout. Null when the summary was produced before these columns existed.
  warm_summary_source_messages?: number | null;
  warm_summary_source_chars?: number | null;
  // Per-topic segmentation of the same warm range as `warm_summary`. Empty/
  // null when the summarizer didn't return a topics fence (older model,
  // malformed output) or on legacy rows. Not persisted across compactions —
  // covers only the currently cached warm range, same as `warm_summary`.
  warm_summary_topics?: SummaryTopicSegment[] | null;
  // Boundary an automatic compaction is preparing right now. The pin only
  // moves once its recap is stored, so this is the only signal the UI has
  // that a compaction is in flight.
  pending_hot_since?: string | null;
  pending_hot_since_seq?: number | null;
  // A user-triggered /compact is running for this thread. Lets a client that
  // remounts mid-compaction (agent switch, reload) restore the busy state.
  manual_compaction_pending?: boolean;
  activity?: ThreadActivity;
  warm_channel_summaries?: WarmChannelSummary[];
}

export interface ThreadDetail extends ThreadMetadata {
  messages: Message[];
  has_more: boolean;
}

/** What a thread is doing right now — GET /threads/:id/activity. */
export interface ThreadActivity {
  run: { phase: string; label: string; started_at: number; agent_id: string | null } | null;
  queue_depth: number;
  compaction: { kind: "manual" | "auto" | "refresh"; boundary_seq: number | null; started_at: number; deadline_at: number } | null;
  busy: boolean;
}

/** Recap of one automation channel (bridge, watcher, scheduled task) committed
 *  at the current boundary — ADR-0044. The chat recap is `warm_summary`. */
export interface WarmChannelSummary {
  channel: string;
  summary: string;
  computed_at: string;
  topics: SummaryTopicSegment[] | null;
}

export interface SummaryTopicFact {
  subject: string;
  content: string;
  tags: string[];
  confidence: "explicit" | "inferred" | "verified";
  /** `namespace/key` of the memory record, once memorized. */
  key?: string;
  origin?: "agent" | "compaction";
}

export interface SummaryTopicSegment {
  title: string;
  start_at: string;
  end_at: string;
  recap: string;
  facts: SummaryTopicFact[];
  /** Messages folded into this topic across compaction passes. */
  message_count?: number;
}

export interface ThreadContextPin {
  hot_since: string | null;
  hot_since_seq: number | null;
  warm_summary: string | null;
  warm_summary_before: string | null;
  warm_summary_before_seq: number | null;
  warm_summary_computed_at: string | null;
  warm_summary_source_messages: number | null;
  warm_summary_source_chars: number | null;
  warm_summary_topics: SummaryTopicSegment[] | null;
  warm_channel_summaries?: WarmChannelSummary[];
  pending_hot_since?: string | null;
  pending_hot_since_seq?: number | null;
}

export interface MemoryItem {
  namespace: string;
  key: string;
  value: unknown;
  created_at: string;
  updated_at: string;
}

export interface MemorySearchHit {
  source: "memory" | "message";
  namespace?: string;
  key?: string;
  thread_id?: string;
  role?: string;
  content: string;
  score: number;
  created_at: string;
  match?: "semantic" | "keyword" | "literal";
}

export interface ModelConfig {
  capabilities?: ModelCapabilities;
  model_metadata?: ModelMetadata;
  name: string;
  provider: "openai" | "anthropic" | "github-copilot" | string;
  model_id: string;
  params: {
    api_key?: string;
    base_url?: string;
    extra_headers?: Record<string, string>;
    temperature?: number;
    max_tokens?: number;
    context_window_tokens?: number;
    // Opt-in provider-hosted web search for models that advertise it. Only
    // the openai adapter reads this; it never changes other providers.
    openai_web_search?: boolean;
    context_tier_proportions?: {
      hot?: number;
      warm?: number;
      facts?: number;
    };
    context_tier_priority?: ["hot" | "warm" | "facts", "hot" | "warm" | "facts", "hot" | "warm" | "facts"];
  };
  // Linked credential row that carries api_key / base_url / extra_headers
  // (or OAuth tokens). NULL on freshly seeded rows; auto-migration fills
  // this for legacy rows that had inline secrets.
  credential_id?: string | null;
  is_default: boolean;
  // Disabled configs are hidden from model pickers and skipped by runtime
  // default/router resolution; the row and its credentials are kept.
  enabled: boolean;
  created_at: string;
  updated_at: string;
}

export interface ModelConfigPatch {
  enabled?: boolean;
  is_default?: true;
}

export interface ModelConfigIn {
  provider: string;
  model_id: string;
  params?: ModelConfig["params"];
  credential_id?: string | null;
  is_default?: boolean;
}

export type CredentialType = "model" | "tts" | "integration" | "bridge";
export type CredentialAuthMethod = "api_key" | "oauth";

export interface Credential {
  id: string;
  type: CredentialType;
  provider: string;
  auth_method: CredentialAuthMethod;
  /**
   * Human-readable name shown in the UI ("Work", "Personal", …). `null`
   * = the renderer falls back to the `id`. Multiple credentials may share
   * a label — uniqueness is on `id` only.
   */
  label: string | null;
  /**
   * `true` = the implicit pick for callers that don't reference a specific
   * credential id (back-compat with the legacy single-instance flows).
   * Exactly one credential per (type, provider) carries `true`.
   */
  is_default: boolean;
  // Server returns this with secret fields redacted to "***" when
  // present. Clients never see plaintext for `api_key`/`client_secret`/
  // `refresh_token`/`access_token` — only their existence.
  params: {
    api_key?: string;
    base_url?: string;
    extra_headers?: Record<string, string>;
    client_id?: string;
    client_secret?: string;
    refresh_token?: string;
    access_token?: string;
    expires_at?: string;
  };
  created_at: string;
  updated_at: string;
}

export interface CredentialIn {
  // Omit to let the server allocate `<type>-<provider>[-N]`.
  id?: string;
  type: CredentialType;
  provider: string;
  auth_method?: CredentialAuthMethod;
  label?: string | null;
  // Server promotes this row to default for its (type, provider) pair.
  // The first row of a pair is always promoted regardless of this value.
  is_default?: boolean;
  params?: Credential["params"];
}

export interface TaskAssignment {
  agent_id: string;
  model_config_name: string;
  tool_policy?: ToolPolicy;
  created_at: string;
  updated_at: string;
}

export interface StreamFilters {
  include_tools?: boolean;
  include_thinking?: boolean;
}

export interface ToolPolicy {
  allow?: string[];
  deny?: string[];
}

export interface StreamOptions {
  filters?: StreamFilters;
  tool_policy?: ToolPolicy;
  // Back-compat: pre-rename clients may still send "normal" / "advanced".
  // Server-side normalization lives in lib/agents/run-thread.ts.
  ui_experience_mode?: "essential" | "full" | "normal" | "advanced";
}

export type MemoryPolicy = "important" | "balanced" | "detailed";

export interface UserProfile {
  id: string;
  name: string;
  icon: string | null;
  about: string;
  created_at: string;
  updated_at: string;
  // Geolocation (opt-in). All null when sharing is off.
  location_lat?: number | null;
  location_lng?: number | null;
  location_accuracy_m?: number | null;
  location_label?: string | null;
  location_updated_at?: string | null;
  location_consent?: number; // 0 | 1
  /**
   * Persona preset selected in the Profile editor (home/work/dev/custom).
   * Drives the Credentials panel's category filter. `null` or absent
   * = no filter (show all integrations — the legacy behaviour).
   */
  preset?: "home" | "work" | "dev" | "custom" | null;
}

export interface AccessWhitelistEntry {
  identity: string;
  display_name: string | null;
  added_at: string;
  last_seen_at: string | null;
}

export interface ToolInfo {
  name: string;
  description: string;
  /** "builtin" = shipped with Jarela; "external" = loaded from JARELA_TOOLS_DIR; "mcp" = MCP server. */
  source?: "builtin" | "external" | "mcp";
  /** UI grouping label (e.g. "Files", "Web", "MCP"). */
  category?: string;
  /** Safety class: read-only inspection, content mutation, or external/workflow execution. */
  capability?: "read" | "write" | "execute";
  /** Global availability before per-agent permissions are applied. */
  status?: "enabled" | "disabled" | "unavailable";
  /** Machine-readable reason for the global status. */
  status_reason?: string;
  /** Whether the current agent may execute this tool. */
  permission?: "enabled" | "disabled" | "unavailable";
  /** Machine-readable reason for the per-agent permission state. */
  permission_reason?: string;
  /**
   * Optional parent group rendered above the category in the Agent editor.
   * Currently used to collapse vendor-native categories (Atlassian, GitHub)
   * under a single "Work" header. `null` (or absent) means render flat.
   */
  group?: string | null;
  /** MCP server name for MCP-sourced tools, used by the permissions panel hierarchy. */
  mcp_server?: string | null;
  /**
   * Credential keys this tool requires before it can run. Declared by
   * external (.cjs) tools via `credentials_required: ["my_api_key"]` and by
   * MCP tools via the same field in their tool annotations. The agent config
   * panel shows a key icon on the tool checkbox when this is non-empty.
   */
  credentials_required?: string[];
  /**
   * Probed dependency state for tools that need code or a binary Jarela does
   * not ship (ADR-0121). Empty for self-contained tools. `state: "missing"`
   * with `installable: true` means the UI can offer an install.
   */
  dependencies?: ToolDependencyInfo[];
  stats?: ToolUsefulnessStats;
  failure_samples?: ToolFailureSampleInfo[];
}

export interface ToolDependencyInfo {
  kind: "node-package" | "executable" | "node-runtime";
  id: string;
  scope?: "managed" | "workspace" | "global" | null;
  state: "satisfied" | "missing" | "unverified";
  installable: boolean;
  required: boolean;
  detail?: string | null;
  hint?: string | null;
  docs_url?: string | null;
}

export type DependencyTargetKind = "tool" | "integration" | "package" | "manifest" | "mcp";

export interface DependencyResolutionInfo {
  target: { kind: DependencyTargetKind; id: string };
  status: "ready" | "unverified" | "install_required" | "manual" | "unknown_target";
  dependencies: ToolDependencyInfo[];
  missing: ToolDependencyInfo[];
  steps: Array<{
    dependency: ToolDependencyInfo;
    spec: unknown;
    command: string[];
    cwd: string | null;
    publisher: string;
    allowlisted: boolean;
  }>;
  manual: ToolDependencyInfo[];
}

export interface DependencyInstallOutcomeInfo {
  target: { kind: DependencyTargetKind; id: string };
  status: "installed" | "already_ready" | "pending_approval" | "blocked" | "manual" | "failed";
  plan: DependencyResolutionInfo;
  result: DependencyResolutionInfo;
  ran: Array<{ command: string[]; cwd: string | null }>;
  pending: Array<{ id: string; spec: string; publisher: string; reason: string }>;
  blocked: Array<{ step: DependencyResolutionInfo["steps"][number]; reason: string }>;
  error: string | null;
}

export type OptionalPackageCategory = "embeddings" | "agent-runtimes" | "messaging" | "connectors";

export interface OptionalPackageStatusInfo {
  id: string;
  category: OptionalPackageCategory;
  label: string;
  summary: string;
  withoutIt: string;
  sizeMb: number;
  docsUrl: string | null;
  /** `runtime:<package>` — accepted by `POST /api/v1/dependencies/install`. */
  target: string;
  state: "satisfied" | "missing" | "unverified";
  installable: boolean;
  detail: string | null;
  hint: string | null;
}

export interface OptionalPackagesResponse {
  packages: OptionalPackageStatusInfo[];
  categories: Array<{
    id: OptionalPackageCategory;
    label: string;
    pendingSizeMb: number;
    packages: OptionalPackageStatusInfo[];
  }>;
}

export interface ToolUsefulnessStats {
  call_count: number;
  success_count: number;
  error_count: number;
  used_count: number;
  success_rate: number;
  usefulness_rate: number;
  score: number;
  never_used: boolean;
  last_called_at: string | null;
}

export interface ToolFailureSampleInfo {
  normalized_reason: string;
  count: number;
  last_seen_at: string;
}

export interface DashboardTierTokens {
  hot_tokens: number;
  warm_tokens: number;
  facts_tokens: number;
  overhead_tokens: number;
  measured_input_tokens: number;
}

export interface DashboardDataQuality {
  measured_messages: number;
  estimated_messages: number;
  measured_pct: number;
}

export interface DashboardCostBreakdown {
  input_cost_usd: number;
  output_cost_usd: number;
  unattributed_cost_usd: number;
}

export interface DashboardSeriesPoint {
  day: string;
  input_tokens_est: number;
  output_tokens_est: number;
  estimated_cost_usd: number;
  cost_breakdown: DashboardCostBreakdown;
  tool_calls: number;
  tool_successes: number;
  tool_errors: number;
  success_rate: number;
  error_rate: number;
  tier_tokens: DashboardTierTokens;
}

export interface DashboardToolTop {
  name: string;
  call_count: number;
  success_count: number;
  error_count: number;
  score: number;
  success_rate: number;
  last_called_at: string | null;
}

export interface DashboardAgentTop {
  agent_id: string;
  agent_name: string;
  message_count: number;
  input_tokens_est: number;
  output_tokens_est: number;
  estimated_cost_usd: number;
  cost_breakdown: DashboardCostBreakdown;
}

export interface DashboardProviderRate {
  provider: string;
  input_per_1m_usd: number | null;
  output_per_1m_usd: number | null;
  source: string;
  inferred: boolean;
  confidence: "high" | "medium" | "low";
  ok: boolean;
  status: number | null;
  error: string | null;
}

export interface DashboardModelRate {
  provider: string;
  model_id: string;
  input_per_1m_usd: number | null;
  output_per_1m_usd: number | null;
  source: string;
  inferred: boolean;
  confidence: "high" | "medium" | "low";
  ok: boolean;
  status: number | null;
  error: string | null;
}

export interface DashboardAggregatorSource {
  id: string;
  name: string;
  source_url: string;
  fetched_at: string;
  last_successful_at: string | null;
  ok: boolean;
  status: number | null;
  error: string | null;
  model_rate_count: number;
}

export interface DashboardAggregatorModelRate {
  aggregator_id: string;
  aggregator_name: string;
  source_url: string;
  fetched_at: string;
  last_successful_at: string | null;
  ok: boolean;
  status: number | null;
  error: string | null;
  provider: string;
  model_id: string;
  aggregator_model_id: string;
  route: string;
  input_per_1m_usd: number | null;
  output_per_1m_usd: number | null;
  cache_read_per_1m_usd: number | null;
  cache_write_per_1m_usd: number | null;
  has_conditional_pricing: boolean;
}

export interface DashboardProviderBreakdown {
  provider: string;
  message_count: number;
  input_tokens_est: number;
  output_tokens_est: number;
  estimated_cost_usd: number;
  cost_breakdown: DashboardCostBreakdown;
}

export interface DashboardModelBreakdown {
  model_config_name: string;
  provider: string;
  model_id: string;
  message_count: number;
  input_tokens_est: number;
  output_tokens_est: number;
  estimated_cost_usd: number;
  cost_breakdown: DashboardCostBreakdown;
}

export interface DashboardDayBreakdown {
  day: string;
  summary: {
    input_tokens_est: number;
    output_tokens_est: number;
    estimated_cost_usd: number;
    cost_breakdown: DashboardCostBreakdown;
    tool_calls: number;
    tool_successes: number;
    tool_errors: number;
    success_rate: number;
    error_rate: number;
    tier_tokens: DashboardTierTokens;
  };
  top_agents: DashboardAgentTop[];
  by_provider: DashboardProviderBreakdown[];
  by_model: DashboardModelBreakdown[];
}

export interface DashboardMetrics {
  generated_at: string;
  days: number;
  summary: {
    input_tokens_est: number;
    output_tokens_est: number;
    estimated_cost_usd: number;
    cost_breakdown: DashboardCostBreakdown;
    recorded_cost_usd: number;
    cache_read_tokens: number;
    cache_hit_rate: number;
    tool_calls: number;
    tool_successes: number;
    tool_errors: number;
    success_rate: number;
    error_rate: number;
    tier_tokens: DashboardTierTokens;
    data_quality: DashboardDataQuality;
  };
  series: DashboardSeriesPoint[];
  top_tools: DashboardToolTop[];
  top_agents: DashboardAgentTop[];
  by_provider: DashboardProviderBreakdown[];
  by_model: DashboardModelBreakdown[];
  breakdowns_by_day: Record<string, DashboardDayBreakdown>;
  pricing: {
    snapshot_generated_at: string | null;
    rates: DashboardProviderRate[];
    model_rates: DashboardModelRate[];
    aggregator_sources: DashboardAggregatorSource[];
    aggregator_model_rates: DashboardAggregatorModelRate[];
    notes: string;
  };
}

export interface DashboardCurrencyInfo {
  currency: string;
  rate_from_usd: number;
  country_code: string | null;
  source: "location" | "default" | "manual";
  updated_at: string;
}

export interface DashboardPricingRefreshResult {
  refreshed: boolean;
  reason: "forced" | "stale" | "missing" | "fresh";
  generated_at: string;
  ttl_days: number;
  source_count: number;
}

export interface DashboardPricingTaskStatus {
  configured: boolean;
  default_agent_configured: boolean;
  default_agent_name: string | null;
  task_agent_name: string | null;
  next_run_at: string | null;
  enabled: boolean;
  schedule: string | null;
  time_zone: string;
}

/** One built-in tool category with its current enable state. */
export interface BuiltinToolCategoryInfo {
  category: string;
  enabled: boolean;
  toolCount: number;
  toolNames: string[];
}

export interface McpServer {
  name: string;
  transport: "stdio" | "http";
  spec: Record<string, unknown>;
  enabled: boolean;
  last_error: string | null;
  created_at: string;
  updated_at: string;
}

export interface McpServerIn {
  name: string;
  transport: "stdio" | "http";
  spec: Record<string, unknown>;
  enabled?: boolean;
}

export interface McpRegistryVariable {
  key: string;
  label: string;
  placeholder?: string;
  secret?: boolean;
  choices?: readonly string[];
  format?: "string" | "number" | "boolean" | "filepath";
  required?: boolean;
  default?: string;
}

export interface IntegrationField {
  key: string;
  label: string;
  placeholder?: string;
  secret: boolean;
  required: boolean;
}

/**
 * One way to authenticate an integration (ADR-0139). `fields` and `required`
 * are keys into `IntegrationDefinition.fields`; the flat list stays the
 * superset and each field's own `required` is the default-mode requirement.
 */
export interface IntegrationAuthMode {
  id: "api_key" | "oauth";
  label: string;
  fields: string[];
  required: string[];
}

export interface IntegrationDefinition {
  name: string;
  label: string;
  description: string;
  fields: IntegrationField[];
  /**
   * Present only for integrations with more than one way to authenticate
   * (today: atlassian). The card shows a mode picker and the save path
   * requires the selected mode's `required` fields. Absent = one flat form.
   */
  auth_modes?: IntegrationAuthMode[];
  /**
   * Persona-filter bucket. Drives whether the Credentials panel shows
   * this integration for the current Profile preset. Optional for
   * back-compat with older clients.
   */
  category?: "llm" | "mail" | "calendar" | "issue-tracker" | "chat" | "infrastructure" | "other";
  /** Whether the integration offers OAuth-based authentication. */
  auth_method?: "api_key" | "oauth";
}

export interface IntegrationStatus {
  name: string;
  configured: boolean;
  /**
   * Auth method stored on the default credential, when one exists. Lets the
   * card open in the mode the server will use (ADR-0139). Optional for
   * back-compat with older servers and for integrations without a row.
   */
  auth_method?: "api_key" | "oauth";
  values: Record<string, string>; // secrets masked as "********"
  updated_at: string | null;
  /**
   * Per-field provenance flags. `"rc"` = pulled from a shell-rc /
   * Windows-registry env var by the env-syncer. `"user"` = the user
   * typed it into the panel. Drives the "from your shell" badge.
   */
  source?: Record<string, "rc" | "user">;
  /** ISO timestamp of the last successful rc-sync write. */
  rc_synced_at?: string | null;
  /**
   * Observed credential health for a configured integration:
   * `verified` (a tool call or probe succeeded), `invalid` (the vendor
   * rejected it), or `unverified` (no evidence yet). Absent when the
   * integration is not configured or an older server omits it.
   */
  credential_status?: "verified" | "invalid" | "unverified";
  /** ISO timestamp of the observation behind credential_status. */
  credential_checked_at?: string | null;
  /** Sanitized vendor message when credential_status is invalid. */
  credential_error?: string | null;
}

export interface IntegrationsListResponse {
  definitions: IntegrationDefinition[];
  statuses: IntegrationStatus[];
}

// ---------------------------------------------------------------------------
// Env-sync — auto-pickup of standard credential env vars from shell rc
// (macOS / Linux) or User-scope registry (Windows). See lib/env/sync.ts.
// ---------------------------------------------------------------------------

export type EnvSyncDiscoverySource =
  | "process"
  | "shell-rc"
  | "windows-registry"
  | "unavailable";

export type EnvSyncAction =
  | "would-write"
  | "skipped-user"
  | "skipped-equal"
  | "skipped-empty"
  | "absent";

export interface EnvSyncCandidate {
  envVar: string | null;
  integration: string;
  field: string;
  current_source: "rc" | "user" | "absent";
  current_value_present: boolean;
  rc_value_preview: string | null;
  action: EnvSyncAction;
}

export interface EnvSyncResult {
  discovered: {
    values: Record<string, string>;       // raw values; UI should not display these directly
    source: EnvSyncDiscoverySource;
    shell: string | null;
    warnings: string[];
    elapsed_ms: number;
  };
  candidates: EnvSyncCandidate[];
  applied_count: number;
  ts: string;
}

/** One allowlist row — env-var name(s) → an existing integration field. */
export interface EnvAllowlistMapping {
  envVars: string[];
  integration: string;
  field: string;
}

/**
 * Allowlist API payload. `defaults` is the code-owned ENV_ALLOWLIST.
 * `overrides` keys are `"<integration>:<field>"` pointing at the user's
 * additional env-var aliases (defaults always remain, even if missing
 * from the override list).
 */
export interface EnvAllowlistConfig {
  defaults: EnvAllowlistMapping[];
  overrides: Record<string, string[]>;
}

export interface ScheduledTask {
  id: string;
  agent_id: string;
  prompt: string;
  description: string | null;
  kind: "once" | "cron";
  schedule: string;            // ISO timestamp for "once", cron expr for "cron"
  next_run_at: string;
  last_run_at: string | null;
  last_error: string | null;
  enabled: boolean;
  // When true the scheduler wraps the prompt with a "reply only if material"
  // directive and a NO_REPLY sentinel. NO_REPLY turns are not persisted at
  // all. All other scheduler firings are tagged with `category=scheduled_task`
  // so the chat-panel filter toolbar can hide them en masse.
  silent: boolean;
  // ADR-0032 — discriminated reaction. 'agent_prompt' (default) runs the
  // agent with `prompt`; 'script' runs a registered reaction.* script with
  // no LLM round-trip.
  reaction_kind: "agent_prompt" | "script";
  reaction_script: string | null;
  reaction_script_args: unknown | null;
  created_at: string;
  updated_at: string;
}

// Event-driven watcher (ADR-0027). Sibling of ScheduledTask: instead of
// firing on a cron, the scheduler polls one built-in tool every
// `interval_seconds` and only invokes the agent when the tool's output
// changes since the previous poll.
export interface Watcher {
  id: string;
  agent_id: string;
  label: string;
  tool: string;
  args: unknown;
  interval_seconds: number;
  next_run_at: string;
  last_run_at: string | null;
  last_fired_at: string | null;
  last_error: string | null;
  enabled: boolean;
  silent: boolean;
  // ADR-0030: optional user-supplied directive substituted for the default
  // "summarise the diff" instruction when the watcher fires. NULL = default.
  reaction_prompt: string | null;
  // ADR-0031: discriminator for the reaction. 'agent_prompt' (default)
  // routes to a PromptFiring (uses reaction_prompt); 'script' routes to a
  // ScriptFiring (uses reaction_script + reaction_script_args).
  reaction_kind: "agent_prompt" | "script";
  reaction_script: string | null;
  reaction_script_args: unknown | null;
  created_at: string;
  updated_at: string;
}

// Document RAG (ADR-0024). A folder on the user's machine that Jarela
// scans on a timer; matching text files are chunked + embedded into
// `document_chunks` and surfaced to agents via the `documents_search`
// tool.
// ADR-0026 — `kind` discriminates local-folder sources from remote ones
// (Jira/Confluence). ADR-0029 added GitHub kinds. For local sources
// `path` is the absolute folder path; for remote sources it is a
// synthetic key (e.g. `jira-project://ACME`, `github-pulls://owner/repo`)
// generated by the API and treated as opaque on the client.
export interface DocumentSource {
  id: string;
  path: string;
  label: string | null;
  enabled: boolean;
  last_scan_at: string | null;
  last_error: string | null;
  created_at: string;
  updated_at: string;
  kind: DocumentSourceKind;
  config: Record<string, unknown> | null;
  stats: DocumentSourceStats;
}

export interface DocumentHit {
  document_id: string;
  source_id: string;
  source_label: string | null;
  rel_path: string;
  abs_path: string;
  chunk_index: number;
  text: string;
  score: number;
  match: "semantic" | "substring";
  excluded?: boolean;
}

export interface DocumentSearchCoverage {
  scanned_chunks: number;
  total_chunks: number;
  truncated: boolean;
  max_scanned_rows: number;
}

export interface DocumentSearchResponse {
  query: string;
  hits: DocumentHit[];
  min_similarity: number;
  coverage: DocumentSearchCoverage;
}

export interface DocumentReindexResult {
  source_id: string;
  stats: {
    scanned: number;
    added: number;
    updated: number;
    removed: number;
    unchanged: number;
    errors: number;
    embed_failed?: number;
    embed_error?: string | null;
  };
}

export interface DocumentSettings {
  embedding_model_config: string | null;
  /** Background rewrite of memory/chat vectors after a model change. */
  reembed?: { running: boolean; total: number; done: number; error: string | null };
  embedding_probe?: {
    ok: boolean;
    provider: string;
    model_id: string;
    dimension?: number;
    error?: string;
    /** Jarela Local is fetching its one-time model download. */
    downloading?: boolean;
  } | null;
}

// Skills (ADR-0074). A skill repo is a directory Jarela scans for
// */SKILL.md (Claude-style) and *.md skill files. At most one repo is
// `writable` — write_skill/delete_skill only ever target it.
export interface SkillRepo {
  id: string;
  path: string;
  label: string | null;
  writable: boolean;
  enabled: boolean;
  created_at: string;
  updated_at: string;
}

export interface SkillRepoIn {
  path: string;
  label?: string | null;
  writable?: boolean;
}

export interface SkillRepoPatch {
  label?: string | null;
  enabled?: boolean;
  writable?: boolean;
}

export interface Skill {
  id: string;
  name: string;
  description: string;
  source: "builtin" | "user";
}

export interface SkillWithContent extends Skill {
  content: string;
}

export interface SkillListResponse {
  skills: Skill[];
  skills_dir: string;
  skills_dirs: string[];
}

export interface PendingAction {
  id: string;
  agent_id: string;
  kind:
    | "install_mcp"
    | "toggle_mcp"
    | "update_agent_tools"
    | "enable_tool_category"
    | "enable_dropin_tool"
    | "allow_site"
    | "update_agent"
    | "start_oauth"
    | "set_provider_key"
    | "enable_integration"
    | "upsert_harness"
    | "write_skill"
    | "ask_choice"
    | "execute_skill"
    | "execute_workflow"
    | "authoring_operation"
    | "update_scheduled_task_prompt"
    | "update_watcher_prompt";
  payload: Record<string, unknown>;
  reason: string | null;
  status: "pending" | "approved" | "denied" | "failed";
  result: unknown;
  created_at: string;
  decided_at: string | null;
}

export interface CodexDelegateJobStatus {
  job_id: string;
  status: "running" | "done" | "error" | "cancelled";
  elapsed_ms: number;
  steps: string[];
  new_steps: string[];
  next_step_index: number;
  project_key: string;
  session_id: string | null;
  resumed: boolean;
  launch: unknown;
  transcript: {
    provider: "Codex";
    parent_message: string;
    steps: string[];
    launch: unknown;
  };
  result?: unknown;
  error?: string | null;
}

export interface McpRegistryEntry {
  id: string;
  name: string;
  description: string;
  category: "Local" | "Web" | "Data" | "Productivity" | "Search" | "Cloud" | "Corporate";
  source: "Official" | "Community" | "Vendor";
  url?: string;
  transport: "stdio" | "http";
  spec: Record<string, unknown>;
  variables?: McpRegistryVariable[];
}

export interface CatalogModel {
  model_metadata?: ModelMetadata;
  id: string;
  context_length: number | null;
  max_output_tokens: number | null;
  hosted_on: string | null;
  capabilities: ModelCapabilities;
}

export type { ContentPart, MessageContent } from "@/lib/tools/runtime/types";

import type {
  Harness as _Harness,
  HarnessSection as _HarnessSection,
  HarnessSectionKey as _HarnessSectionKey,
} from "@/lib/agents/harness/types";

export type {
  Harness,
  HarnessSection,
  HarnessSectionKey,
} from "@/lib/agents/harness/types";
export {
  HARNESS_SECTION_KEYS,
  DEFAULT_HARNESS_ID,
  isBuiltinHarnessId,
  SECTION_DISPLAY,
} from "@/lib/agents/harness/types";

export interface HarnessListResponse {
  harnesses: _Harness[];
  default_harness_id: string;
}

export interface HarnessIn {
  name: string;
  description?: string;
  sections?: Partial<Record<_HarnessSectionKey, Partial<_HarnessSection>>>;
}

export interface HarnessPatch {
  name?: string;
  description?: string;
  sections?: Partial<Record<_HarnessSectionKey, Partial<_HarnessSection>>>;
}

export type SSEEventType =
  | {
    type: "stream_snapshot";
    text: string;
    tool_events: Array<
      | { type: "tool_call"; id: string; name: string; arguments: Record<string, unknown> }
      | { type: "tool_result"; id: string; name: string; result: unknown }
      | { type: "tool_progress"; id: string; name: string; text: string }
    >;
    message: string;
  }
  | { type: "text_delta"; delta: string }
  | { type: "thinking_delta"; delta: string }
  | { type: "status"; phase: "starting" | "preparing" | "compacting" | "thinking"; label: string }
  | { type: "tool_call"; id: string; name: string; arguments: Record<string, unknown> }
  | { type: "tool_result"; id: string; name: string; result: unknown }
  // Zero or more of these can arrive between a call's "tool_call" and
  // "tool_result" — incremental status from inside a still-running tool
  // (e.g. claude_delegate relaying the sub-agent's own turns). `id` matches
  // the same call's "tool_call"/"tool_result" id.
  | { type: "tool_progress"; id: string; name: string; text: string }
  // Output-validator retry (ADR-0037) discarding a flagged completed reply:
  // the client must clear its streaming text buffer before the retry's own
  // "text_delta" chunks arrive, so the corrected reply replaces rather than
  // appends to the flagged one.
  | { type: "reset_text" }
  | { type: "done"; message_id: string; usage: { input_tokens: number; output_tokens: number } }
  | { type: "error"; message: string; code: string; credential_id?: string; provider?: string }
  // Server is rejecting a new POST/WS message because a run is already in
  // flight for this thread (another tab, another device). The stream that
  // follows replays the in-flight run's buffered events plus live deltas;
  // the client should re-queue the user message locally and resubmit after
  // the upcoming `done` event.
  | { type: "run_in_flight"; thread_id: string };

// ---------------------------------------------------------------------------
// Bridges (external comm channels: WhatsApp via Baileys, …)
// ---------------------------------------------------------------------------

export type BridgeKind = string;
export type BridgeStatus = "disconnected" | "pairing" | "connected" | "error";

export interface BridgeModuleInfo {
  kind: BridgeKind;
  label: string;
  description: string;
  setupInstructions: string;
  remoteIdLabel: string;
  remoteIdPlaceholder: string;
  chatDirectory: boolean;
  chatLookup?: {
    inputType: "text" | "tel";
    placeholder: string;
    notFoundMessage: string;
    description: string;
  };
  pairing?: {
    actionLabel: string;
    confirmMessage: string;
    qrAlt: string;
    qrInstructions: string;
  };
  groupEventSubscriptions: boolean;
  attachmentDescription?: string;
}

export interface Bridge {
  id: string;
  kind: BridgeKind;
  name: string;
  status: BridgeStatus;
  last_error: string | null;
  paired_id: string | null;
  enabled: boolean;
  event_subscriptions: {
    group_profile_updates: boolean;
    group_participants_updates: boolean;
  };
  created_at: string;
  updated_at: string;
}

export interface BridgeIn {
  kind: BridgeKind;
  name: string;
}

export interface BridgePatch {
  name?: string;
  enabled?: boolean;
  event_subscriptions?: {
    group_profile_updates?: boolean;
    group_participants_updates?: boolean;
  };
}

export interface BridgeLiveStatus {
  id: string;
  status: BridgeStatus;
  /** Data URL (image/png;base64,…) for the pairing QR, present only while `status==='pairing'`. */
  qr_data_url: string | null;
  last_error: string | null;
  paired_id: string | null;
  running: boolean;
  enabled: boolean;
}

// ---------------------------------------------------------------------------
// Browser extension control
// ---------------------------------------------------------------------------

export interface BrowserExtensionStatus {
  connected: boolean;
  pollerWaiting: number;
  lastSeenMs: number;
  pendingCommands: number;
  liveness_window_ms: number;
}

export interface BrowserTabInfo {
  tab_id: number;
  window_id: number;
  index: number;
  active: boolean;
  focused_window: boolean;
  pinned_target: boolean;
  foreground: boolean;
  title: string;
  url: string;
  host: string;
  status: string;
  usable: boolean;
  unusable_reason?: string;
}

export interface BrowserTabsResponse {
  tabs: BrowserTabInfo[];
  total: number;
  current_tab_id: number | null;
  foreground_tab_id: number | null;
  pinned_tab_id: number | null;
}

export interface BrowserActivateResponse {
  tab_id: number;
  window_id: number;
  title: string;
  url: string;
  host: string;
  focused: boolean;
}

export type BrowserCommandStatus = "queued" | "running" | "succeeded" | "failed";

export interface BrowserCommandLogEntry {
  cmd_id: string;
  type: string;
  status: BrowserCommandStatus;
  host: string | null;
  tab_id: number | null;
  summary: string;
  retryable: boolean;
  retry_payload: Record<string, unknown> | null;
  risk_level: string | null;
  risk_reasons: string[];
  last_phase: string | null;
  last_progress_at: string | null;
  error: string | null;
  created_at: string;
  updated_at: string;
  completed_at: string | null;
}

export interface BrowserHistoryResponse {
  commands: BrowserCommandLogEntry[];
}

export type ArtifactKind = "browser" | "generated" | "attachment" | "other";

export interface ArtifactLifecycleSettings {
  retention_days: number;
  max_total_mb: number;
  include_browser_artifacts: boolean;
  include_generated_media: boolean;
}

export interface ArtifactFileInfo {
  name: string;
  kind: ArtifactKind;
  media_type: string;
  size: number;
  created_at: string;
  updated_at: string;
  age_days: number;
}

export interface ArtifactInventory {
  files: ArtifactFileInfo[];
  total_files: number;
  total_bytes: number;
  browser_bytes: number;
  generated_bytes: number;
}

export interface ArtifactCleanupResult {
  deleted: ArtifactFileInfo[];
  deleted_count: number;
  deleted_bytes: number;
  dry_run: boolean;
  before: ArtifactInventory;
  after: ArtifactInventory;
}

export interface ArtifactLifecycleResponse {
  settings: ArtifactLifecycleSettings;
  inventory: ArtifactInventory;
}

export interface ArtifactCleanupResponse {
  settings: ArtifactLifecycleSettings;
  result: ArtifactCleanupResult;
}

export interface BridgeRoute {
  id: string;
  bridge_id: string;
  remote_jid: string;       // "*" (catch-all) or e.g. "5511999990000@s.whatsapp.net" / "<group-id>@g.us"
  agent_id: string;
  label: string | null;
  // When true, the agent still runs (records history, executes tools) on
  // every inbound message but the dispatcher suppresses the outbound reply.
  // Per-route so the same agent can be a replier in one chat and an
  // observer in another. Hardwired guard — overrides `respond_to`; the
  // adapter re-checks this inside its own send path so even tool calls
  // can't bypass it.
  silent_mode: boolean;
  // Which inbound sender role triggers an outbound reply. The agent
  // ALWAYS runs (so it sees the full conversation), but the reply only
  // goes out when the message that triggered the run matches this role.
  // - 'counterpart' (default): agent answers the user's chat partner /
  //   group members but stays quiet on the user's own messages.
  // - 'user': agent only reacts to the paired user's own messages.
  // silent_mode overrides — when set, nothing goes out regardless.
  respond_to: "user" | "counterpart" | "device";
  created_at: string;
  updated_at: string;
}

export interface BridgeRouteIn {
  remote_jid: string;       // "*" enables fallback routing for otherwise-unmatched chats
  agent_id: string;
  label?: string | null;
  silent_mode?: boolean;
  respond_to?: "user" | "counterpart" | "device";
}

export interface BridgeRoutePatch {
  remote_jid?: string;
  agent_id?: string;
  label?: string | null;
  silent_mode?: boolean;
  respond_to?: "user" | "counterpart" | "device";
}

export interface BridgeChat {
  remote_jid: string;
  name: string | null;
  is_group: boolean;
  last_message_at: number | null;
}

export interface BridgeChatsResponse {
  running: boolean;
  chats: BridgeChat[];
}

// ---------------------------------------------------------------------------
// Bridge ignore list — per-bridge chat blocklist
// ---------------------------------------------------------------------------

/**
 * A chat blocked from ever entering the agent pipeline on this bridge.
 * When an entry exists, the router returns null for inbound messages
 * from `remote_jid` regardless of whether an explicit route or catch-all
 * would otherwise match — no thread history, no memory writes, no tools.
 * Delete the entry to resume forwarding.
 */
export interface BridgeIgnore {
  id: string;
  bridge_id: string;
  remote_jid: string;
  label: string | null;      // captured at add time so the UI can name the chat later
  created_at: string;
}

export interface BridgeIgnoreIn {
  remote_jid: string;        // exact JID; '*' is rejected server-side
  label?: string | null;
}

// ---------------------------------------------------------------------------
// Proxy configuration (ADR-0009)
// ---------------------------------------------------------------------------

export type ProxyMode = "off" | "manual" | "system";
export type ProxyScheme = "http" | "https";        // ADR-0012

export interface ProxyConfigStatus {
  mode: ProxyMode;
  scheme: ProxyScheme;               // ADR-0012
  host: string | null;
  port: number | null;
  username: string | null;
  password: string | null;           // SECRET_MASK ("********") when set, null when unset
  no_proxy: string | null;
  ca_bundle: string | null;          // PEM, plaintext (ADR-0012). Public cert, not masked.
  updated_at: string | null;
}

export interface ProxyConfigInput {
  mode: ProxyMode;
  scheme?: ProxyScheme;
  host?: string | null;
  port?: number | null;
  username?: string | null;
  password?: string | null;          // omit or send SECRET_MASK to keep existing
  no_proxy?: string | null;
  ca_bundle?: string | null;         // null/"" clears; non-empty must be PEM
}

export interface ProxyApplyResult {
  source: "env" | "manual" | "system" | "off";
  proxyUrl: string | null;           // password redacted as "***"
  note?: string;
  // ADR-0020: in `system` mode on macOS the dispatcher auto-extracts the
  // System + login keychain trust stores into a PEM bundle and uses it
  // as the per-request CA. Surfaced so the UI can show
  // "System trust: 187 certs from ~/.jarela/system-ca.pem".
  caBundlePath?: string;
  caBundleCertCount?: number;
  caBundleSource?: "macos-keychain";
}

export interface ProxyConfigEnvelope {
  config: ProxyConfigStatus;
  env_override: boolean;             // true when HTTPS_PROXY env var was set at boot — DB config is ignored
  applied?: ProxyApplyResult;        // present on PUT/DELETE responses
}

// A host the user has approved the agent to use as them. The single
// approval grants both browser-RPC navigation and cookie passthrough.
// Cookie values never appear here — only `has_cookies` and the timestamps.
export interface AllowedSiteStatus {
  hostname: string;
  ssrf_bypass: boolean;
  has_cookies: boolean;
  created_at: string;
  last_used_at: string | null;
  cookies_updated_at: string | null;
}

export interface TailscaleStatus {
  installed: boolean;
  logged_in: boolean;
  fqdn: string | null;
  serving: boolean;
  serve_recipe: string;
  install_script: string;
  uninstall_script: string;
}

export interface ExtensionInfo {
  name: string;
  file: string | null;
}

// External drop-in provider (a .cjs file in PROVIDERS_DIR). When the module
// declares `credentials`, the provider gains a first-class entry in the
// Credentials panel and the model-editor credential picker just like native
// providers (Anthropic, OpenAI, etc.).
export interface ExternalProviderInfo extends ExtensionInfo {
  label: string;
  description: string;
  credentials: IntegrationField[];
}

// A secret slot declared by an external tool (ADR-0023). `is_set` indicates
// whether a value is currently persisted in the encrypted store; the actual
// secret never leaves the server.
export interface ToolSecretSlotInfo {
  key: string;
  label?: string;
  required?: boolean;
  description?: string;
  is_set: boolean;
}

// A non-secret configuration slot declared by an external tool. The current
// value is returned directly (not masked) since config is not sensitive.
export interface ToolConfigSlotInfo {
  key: string;
  label?: string;
  type: "string" | "number" | "boolean";
  required?: boolean;
  default?: string;
  description?: string;
  value: string | null;
}

export interface ExternalToolInfo extends ExtensionInfo {
  description: string;
  category: string | null;
  enabled: boolean;
  secrets: ToolSecretSlotInfo[];
  config: ToolConfigSlotInfo[];
}

export interface ExtensionLoadError {
  kind: "provider" | "tool";
  file: string;
  error: string;
}

// Response from POST /api/v1/system/abort — soft reset that cancels every
// in-flight LangGraph run without exiting the process.
export interface SystemAbortResponse {
  aborted: number;
  reason: string;
}

// Response from POST /api/v1/system/restart — schedules process.exit(0)
// ~250ms after responding so the supervisor can relaunch.
export interface SystemRestartResponse {
  accepted: boolean;
  reason: string | null;
  hint: string;
}

export interface ExtensionsListResponse {
  directories: { providers: string; tools: string };
  providers: ExternalProviderInfo[];
  tools: ExternalToolInfo[];
  errors: ExtensionLoadError[];
}

/**
 * Hot-loaded vanilla LangChain tool packages. Surface for the
 * Tools → LangChain packages UI panel.
 */
export interface LangChainPackageManifest {
  package: string;
  export: string;
  category: string;
  capability: "read" | "write" | "execute";
  args?: Record<string, unknown>;
  requiredEnv?: string[];
}

export interface LangChainPackageManifestRecord {
  name: string;
  manifest: LangChainPackageManifest;
  enabled: boolean;
}

export interface LangChainPackageLoadResult {
  registered: string[];
  skipped: { manifest: string; reason: string }[];
  errors: { manifest: string; error: string }[];
}

export interface LangChainPackageListResponse extends LangChainPackageLoadResult {
  packagesDir: string;
  defaults: DefaultLangChainPackageInfo[];
}

export interface DefaultLangChainPackageInfo {
  id: string;
  label: string;
  category: string;
  integrationId: string;
  npmPackage: string;
  toolCounts: { read: number; write: number; execute: number };
  description: string;
  enabled: boolean;
  installed: boolean;
}

export interface LangChainPackageManifestInput {
  name: string;
  package: string;
  export?: string;
  category: string;
  capability?: "read" | "write" | "execute";
  args?: Record<string, unknown>;
  requiredEnv?: string[];
}

export interface LangChainPackagePendingInstall {
  id: string;
  spec: string;
  version: string | null;
  publisher: string;
  reason: string;
  createdAt: string;
}

export interface LangChainPackageIntrospectedTool {
  export: string;
  name: string;
  description: string;
  requiredEnv: string[];
}

export interface LangChainPackageInstallResult {
  status: "installed";
  spec: string;
  publisher: string;
  resolvedPackage: string;
  installedVersion: string | null;
  tools: LangChainPackageIntrospectedTool[];
}

export interface LangChainPackagePendingResponse {
  status: "pending";
  approvalId: string;
  publisher: string;
  spec: string;
  reason: string;
}

export type LangChainPackageInstallResponse =
  | LangChainPackageInstallResult
  | LangChainPackagePendingResponse;

export interface LangChainPackageManifestCreateResult {
  record: LangChainPackageManifestRecord;
  load: LangChainPackageLoadResult;
}

export interface LangChainCatalogEntry {
  id: string;
  label: string;
  npmPackage: string;
  manifestPackage?: string;
  exportName: string;
  description: string;
  category: string;
  capability?: "read" | "write" | "execute";
  requiredEnv?: string[];
  docsUrl?: string;
}

export interface LangChainCatalogResponse {
  entries: LangChainCatalogEntry[];
}
