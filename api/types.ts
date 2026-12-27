import type { UsageProfile } from "@/lib/agents/usage-profile";
import type { ModelCapabilities, MediaInputProfile, ManualModelFamily, ManualMediaProfile } from "@/lib/providers/model-profile";
import type { ModelSpeedStats } from "@/lib/providers/model-speed";
import type { ModelMetadata } from "@/lib/stores/model-metadata";
import type { SttEngine } from "@/lib/voice/stt/types";
import type { TtsEngine, VoiceTtsFormat } from "@/lib/voice/tts/engine";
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

interface Timestamps {
  created_at: string;
  updated_at: string;
}

type ReactionKind = "agent_prompt" | "script";
type ToolCapability = "read" | "write" | "execute";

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

export interface AgentConfig extends Timestamps {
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
  voice_stt_engine: SttEngine;
  voice_tts_engine: TtsEngine;
  voice_openrouter_stt_model: string;
  voice_openrouter_tts_model: string;
  voice_openrouter_voice: string;
  voice_tts_format: VoiceTtsFormat;
  voice_auto_speak: boolean;
  voice_browser_voice: string;
  harness_id: string | null;
  delegate_targets: string[];
  context_tier_proportions: { hot: number; warm: number; facts: number } | null;
  anti_hallucination_mode: "off" | "regex" | "model" | null;
  anti_hallucination_model_config: string | null;
  citation_strictness: CitationStrictness;
  tool_credentials: Record<string, string>;
  /** @deprecated Legacy field retained for compatibility; `usage_strategy` controls routing. */
  router_policy?: "cheap" | "fast" | "balanced" | "quality" | null;
  /** @deprecated Legacy field retained for compatibility; `usage_strategy` controls routing. */
  router_enabled?: boolean | null;
  usage_strategy?: "cost_saving" | "fast" | "balanced" | "high_reasoning" | null;
}

export type CitationStrictness = "off" | "informational" | "standard" | "strict";

export interface AgentConfigIn extends Partial<Omit<AgentConfig, "id" | "name" | keyof Timestamps>> {
  name: string;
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
  seq?: number;
  tool_events?: PersistedToolEvent[];
  category?: string | null;
  usage?: MessageUsage | null;
  metadata?: MessageMetadata | null;
  status?: 'pending' | 'sent' | 'steering' | 'steering_uncertain' | 'confirmed';
}

export interface CitationClaim {
  text: string;
  marker?: number | null;
  link: string | null;
  verified: boolean;
  reason: string;
}

export interface SourceManifestEntry {
  n: number;
  label: string;
  href: string;
}

/** ADR-0064: coarse type bucket and count only; original values never cross the trust boundary. */
export interface RedactionSummaryEntry {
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
  hidden_from_chat?: boolean;
  voice_input?: boolean;
  citations?: {
    checker_model: string;
    claims: CitationClaim[];
    unverified_links: string[];
    sources?: SourceManifestEntry[];
  };
  redaction_summary?: RedactionSummaryEntry[];
  routing?: RouteDecisionMetadata;
  automation_activity?: AutomationActivityMetadata;
  bridge_conversation?: {
    key: string;
    bridge_id: string;
    chat_id: string;
  };
  memory_recall?: {
    memory_hits: number;
    message_hits: number;
  };
}

export type AutomationActivitySource = "scheduled_task" | "watcher" | "bridge";
export type AutomationActivityState = "queued" | "checking" | "complete";
export type AutomationActivityDisposition = "action" | "no_action" | "needs_approval" | "failed" | "cancelled" | "expired";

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
  cancel_actor?: "user" | "system";
  cancel_reason?: string;
}

export interface MessageUsage {
  input_tokens: number;
  output_tokens: number;
  hot_tokens: number | null;
  warm_tokens: number | null;
  facts_tokens: number | null;
  overhead_tokens: number | null;
  hot_budget_tokens: number | null;
  warm_budget_tokens: number | null;
  facts_budget_tokens: number | null;
  context_window_tokens: number | null;
  cache_creation_input_tokens: number | null;
  cache_read_input_tokens: number | null;
  thinking_tokens: number | null;
  cost_usd: number | null;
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

export interface ThreadMetadata extends ThreadSummary, Partial<ThreadContextPin> {
  context_window_tokens?: number | null;
  dreaming_enabled?: boolean;
  manual_compaction_pending?: boolean;
  activity?: ThreadActivity;
}

export interface ThreadDetail extends ThreadMetadata {
  messages: Message[];
  has_more: boolean;
}

export interface ThreadActivity {
  run: { phase: string; label: string; started_at: number; agent_id: string | null } | null;
  queue_depth: number;
  compaction: { kind: "manual" | "auto" | "refresh"; boundary_seq: number | null; started_at: number; deadline_at: number } | null;
  busy: boolean;
}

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
  key?: string;
  origin?: "agent" | "compaction";
}

export interface SummaryTopicSegment {
  title: string;
  start_at: string;
  end_at: string;
  recap: string;
  facts: SummaryTopicFact[];
  message_count?: number;
}

export interface MemoryItem extends Timestamps {
  namespace: string;
  key: string;
  value: unknown;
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

type ContextTier = "hot" | "warm" | "facts";

type CredentialConnectionParams = {
  api_key?: string;
  base_url?: string;
  extra_headers?: Record<string, string>;
};

export interface ModelConfig extends Timestamps {
  capabilities?: ModelCapabilities;
  media?: MediaInputProfile;
  speed?: ModelSpeedStats | null;
  speed_tags?: string[];
  tags?: string[];
  default_tags?: string[];
  capability_tags?: string[];
  tags_source?: "user" | "default";
  model_metadata?: ModelMetadata;
  name: string;
  provider: "openai" | "anthropic" | "github-copilot" | string;
  model_id: string;
  params: CredentialConnectionParams & {
    temperature?: number;
    max_tokens?: number;
    context_window_tokens?: number;
    openai_web_search?: boolean;
    model_family?: ManualModelFamily;
    media?: ManualMediaProfile;
    tags?: string[];
    context_tier_proportions?: Partial<Record<ContextTier, number>>;
    context_tier_priority?: [ContextTier, ContextTier, ContextTier];
  };
  credential_id?: string | null;
  is_default: boolean;
  enabled: boolean;
}

export interface ModelConfigPatch {
  enabled?: boolean;
  is_default?: true;
}

export interface ModelConfigIn
  extends Pick<ModelConfig, "provider" | "model_id">, Partial<Pick<ModelConfig, "params" | "credential_id" | "is_default">> {}

export type CredentialType = "model" | "tts" | "integration" | "bridge";
export type CredentialAuthMethod = "api_key" | "oauth";

export interface Credential extends Timestamps {
  id: string;
  type: CredentialType;
  provider: string;
  auth_method: CredentialAuthMethod;
  label: string | null;
  is_default: boolean;
  /** Secret fields are redacted to "***"; clients never see plaintext. */
  params: CredentialConnectionParams & {
    client_id?: string;
    client_secret?: string;
    refresh_token?: string;
    access_token?: string;
    expires_at?: string;
  };
}

export interface CredentialIn
  extends Pick<Credential, "type" | "provider">, Partial<Pick<Credential, "id" | "auth_method" | "label" | "is_default" | "params">> {}

export interface TaskAssignment extends Timestamps {
  agent_id: string;
  model_config_name: string;
  tool_policy?: ToolPolicy;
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
  ui_experience_mode?: "essential" | "full" | "normal" | "advanced";
}

export type MemoryPolicy = "important" | "balanced" | "detailed";

export interface UserProfile extends Timestamps {
  id: string;
  name: string;
  icon: string | null;
  about: string;
  location_lat?: number | null;
  location_lng?: number | null;
  location_accuracy_m?: number | null;
  location_label?: string | null;
  location_updated_at?: string | null;
  location_consent?: number; // 0 | 1
  preset?: "home" | "work" | "dev" | "custom" | null;
}

export interface AccessWhitelistEntry {
  identity: string;
  display_name: string | null;
  added_at: string;
  last_seen_at: string | null;
}

type ToolAvailability = "enabled" | "disabled" | "unavailable";

export interface ToolInfo {
  name: string;
  description: string;
  source?: "builtin" | "external" | "mcp";
  category?: string;
  capability?: ToolCapability;
  status?: ToolAvailability;
  status_reason?: string;
  permission?: ToolAvailability;
  permission_reason?: string;
  group?: string | null;
  mcp_server?: string | null;
  credentials_required?: string[];
  dependencies?: ToolDependencyInfo[];
  stats?: ToolUsefulnessStats;
  failure_samples?: ToolFailureSampleInfo[];
}

type DependencyState = "satisfied" | "missing" | "unverified";

export interface ToolDependencyInfo {
  kind: "node-package" | "executable" | "node-runtime";
  id: string;
  scope?: "managed" | "workspace" | "global" | null;
  state: DependencyState;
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
  target: DependencyResolutionInfo["target"];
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
  target: string;
  state: DependencyState;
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

interface ToolCallCounts {
  call_count: number;
  success_count: number;
  error_count: number;
  success_rate: number;
  score: number;
  last_called_at: string | null;
}

export interface ToolUsefulnessStats extends ToolCallCounts {
  used_count: number;
  usefulness_rate: number;
  never_used: boolean;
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

interface DashboardUsageCost {
  input_tokens_est: number;
  output_tokens_est: number;
  estimated_cost_usd: number;
  cost_breakdown: DashboardCostBreakdown;
}

interface DashboardToolActivity {
  tool_calls: number;
  tool_successes: number;
  tool_errors: number;
  success_rate: number;
  error_rate: number;
  tier_tokens: DashboardTierTokens;
}

type DashboardDaySummary = DashboardUsageCost & DashboardToolActivity;

export interface DashboardSeriesPoint extends DashboardUsageCost, DashboardToolActivity {
  day: string;
}

export interface DashboardToolTop extends ToolCallCounts {
  name: string;
}

export interface DashboardAgentTop extends DashboardUsageCost {
  agent_id: string;
  agent_name: string;
  message_count: number;
}

interface DashboardFetchStatus {
  ok: boolean;
  status: number | null;
  error: string | null;
}

interface DashboardTokenRates {
  input_per_1m_usd: number | null;
  output_per_1m_usd: number | null;
}

export interface DashboardProviderRate extends DashboardFetchStatus, DashboardTokenRates {
  provider: string;
  source: string;
  inferred: boolean;
  confidence: "high" | "medium" | "low";
}

export interface DashboardModelRate extends DashboardProviderRate {
  model_id: string;
}

interface DashboardAggregatorFetch extends DashboardFetchStatus {
  source_url: string;
  fetched_at: string;
  last_successful_at: string | null;
}

export interface DashboardAggregatorSource extends DashboardAggregatorFetch {
  id: string;
  name: string;
  model_rate_count: number;
}

export interface DashboardAggregatorModelRate extends DashboardAggregatorFetch, DashboardTokenRates {
  aggregator_id: string;
  aggregator_name: string;
  provider: string;
  model_id: string;
  aggregator_model_id: string;
  route: string;
  cache_read_per_1m_usd: number | null;
  cache_write_per_1m_usd: number | null;
  has_conditional_pricing: boolean;
}

export interface DashboardProviderBreakdown extends DashboardUsageCost {
  provider: string;
  message_count: number;
}

export interface DashboardModelBreakdown extends DashboardProviderBreakdown {
  model_config_name: string;
  model_id: string;
}

interface DashboardBreakdowns {
  top_agents: DashboardAgentTop[];
  by_provider: DashboardProviderBreakdown[];
  by_model: DashboardModelBreakdown[];
}

export interface DashboardDayBreakdown extends DashboardBreakdowns {
  day: string;
  summary: DashboardDaySummary;
}

export interface DashboardMetrics extends DashboardBreakdowns {
  generated_at: string;
  days: number;
  summary: DashboardDaySummary & {
    recorded_cost_usd: number;
    cache_read_tokens: number;
    cache_hit_rate: number;
    data_quality: DashboardDataQuality;
  };
  series: DashboardSeriesPoint[];
  top_tools: DashboardToolTop[];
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

export interface BuiltinToolCategoryInfo {
  category: string;
  enabled: boolean;
  toolCount: number;
  toolNames: string[];
}

export interface McpServerIn {
  name: string;
  transport: "stdio" | "http";
  spec: Record<string, unknown>;
  enabled?: boolean;
}

export interface McpServer extends Required<McpServerIn>, Timestamps {
  last_error: string | null;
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
  auth_modes?: IntegrationAuthMode[];
  category?: "llm" | "mail" | "calendar" | "issue-tracker" | "chat" | "infrastructure" | "other";
  auth_method?: "api_key" | "oauth";
}

export interface IntegrationStatus {
  name: string;
  configured: boolean;
  auth_method?: "api_key" | "oauth";
  values: Record<string, string>; // secrets masked as "********"
  updated_at: string | null;
  source?: Record<string, "rc" | "user">;
  rc_synced_at?: string | null;
  credential_status?: "verified" | "invalid" | "unverified";
  credential_checked_at?: string | null;
  credential_error?: string | null;
}

export interface IntegrationsListResponse {
  definitions: IntegrationDefinition[];
  statuses: IntegrationStatus[];
}

export type EnvSyncDiscoverySource = "process" | "shell-rc" | "windows-registry" | "unavailable";

export type EnvSyncAction = "would-write" | "skipped-user" | "skipped-equal" | "skipped-empty" | "absent";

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

export interface EnvAllowlistMapping {
  envVars: string[];
  integration: string;
  field: string;
}

export interface EnvAllowlistConfig {
  defaults: EnvAllowlistMapping[];
  overrides: Record<string, string[]>;
}

interface AutomationJob extends Timestamps {
  id: string;
  agent_id: string;
  next_run_at: string;
  last_run_at: string | null;
  last_error: string | null;
  enabled: boolean;
  silent: boolean;
  reaction_kind: ReactionKind;
  reaction_script: string | null;
  reaction_script_args: unknown | null;
}

export interface ScheduledTask extends AutomationJob {
  prompt: string;
  description: string | null;
  kind: "once" | "cron";
  schedule: string;            // ISO timestamp for "once", cron expr for "cron"
  /** Consecutive failed attempts of the current occurrence; 0 when healthy. */
  attempt_count: number;
}

export interface Watcher extends AutomationJob {
  label: string;
  tool: string;
  args: unknown;
  interval_seconds: number;
  last_fired_at: string | null;
  reaction_prompt: string | null;
}

export interface DocumentSource extends Timestamps {
  id: string;
  path: string;
  label: string | null;
  enabled: boolean;
  last_scan_at: string | null;
  last_error: string | null;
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
  reembed?: { running: boolean; total: number; done: number; error: string | null };
  embedding_probe?: {
    ok: boolean;
    provider: string;
    model_id: string;
    dimension?: number;
    error?: string;
    downloading?: boolean;
  } | null;
}

export interface SkillRepoPatch {
  label?: string | null;
  enabled?: boolean;
  writable?: boolean;
}

export interface SkillRepo extends Required<SkillRepoPatch>, Timestamps {
  id: string;
  path: string;
}

export interface SkillRepoIn {
  path: string;
  label?: string | null;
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

export interface McpRegistryEntry extends Pick<McpServerIn, "name" | "transport" | "spec"> {
  id: string;
  description: string;
  category: "Local" | "Web" | "Data" | "Productivity" | "Search" | "Cloud" | "Corporate";
  source: "Official" | "Community" | "Vendor";
  url?: string;
  variables?: McpRegistryVariable[];
}

export interface CatalogModel {
  model_metadata?: ModelMetadata;
  id: string;
  context_length: number | null;
  max_output_tokens: number | null;
  hosted_on: string | null;
  capabilities: ModelCapabilities;
  media?: MediaInputProfile;
  speed?: ModelSpeedStats | null;
  speed_tags?: string[];
  default_tags?: string[];
  capability_tags?: string[];
}

export type { ContentPart, MessageContent } from "@/lib/tools/runtime/types";

import type { Harness as _Harness, HarnessSection as _HarnessSection, HarnessSectionKey as _HarnessSectionKey } from "@/lib/agents/harness/types";

export type { Harness, HarnessSection, HarnessSectionKey } from "@/lib/agents/harness/types";
export { HARNESS_SECTION_KEYS, DEFAULT_HARNESS_ID, isBuiltinHarnessId, SECTION_DISPLAY } from "@/lib/agents/harness/types";

export interface HarnessListResponse {
  harnesses: _Harness[];
  default_harness_id: string;
}

export interface HarnessIn {
  name: string;
  description?: string;
  sections?: Partial<Record<_HarnessSectionKey, Partial<_HarnessSection>>>;
}

export type HarnessPatch = Partial<HarnessIn>;

type ToolStreamEvent =
  | { type: "tool_call"; id: string; name: string; arguments: Record<string, unknown> }
  | { type: "tool_result"; id: string; name: string; result: unknown }
  | { type: "tool_progress"; id: string; name: string; text: string };

export type SSEEventType =
  | { type: "stream_snapshot"; text: string; tool_events: ToolStreamEvent[]; message: string }
  | { type: "text_delta"; delta: string }
  | { type: "thinking_delta"; delta: string }
  | { type: "status"; phase: "starting" | "preparing" | "compacting" | "thinking"; label: string }
  | ToolStreamEvent
  | { type: "reset_text" }
  | { type: "done"; message_id: string; usage: { input_tokens: number; output_tokens: number } }
  | { type: "error"; message: string; code: string; credential_id?: string; provider?: string }
  | { type: "run_in_flight"; thread_id: string };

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

interface BridgeConnection {
  id: string;
  status: BridgeStatus;
  last_error: string | null;
  paired_id: string | null;
  enabled: boolean;
}

export interface BridgeIn {
  kind: BridgeKind;
  name: string;
}

export interface Bridge extends BridgeConnection, BridgeIn, Timestamps {
  event_subscriptions: {
    group_profile_updates: boolean;
    group_participants_updates: boolean;
  };
}

export interface BridgePatch {
  name?: string;
  enabled?: boolean;
  event_subscriptions?: Partial<Bridge["event_subscriptions"]>;
}

export interface BridgeLiveStatus extends BridgeConnection {
  qr_data_url: string | null;
  running: boolean;
}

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

export interface BrowserActivateResponse extends Pick<BrowserTabInfo, "tab_id" | "window_id" | "title" | "url" | "host"> {
  focused: boolean;
}

export type BrowserCommandStatus = "queued" | "running" | "succeeded" | "failed";

export interface BrowserCommandLogEntry extends Timestamps {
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

export interface ArtifactFileInfo extends Timestamps {
  name: string;
  kind: ArtifactKind;
  media_type: string;
  size: number;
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

export interface BridgeRouteIn {
  remote_jid: string;       // "*" enables fallback routing for otherwise-unmatched chats
  agent_id: string;
  label?: string | null;
  /** Hard guard: the agent runs but no reply is sent; overrides `respond_to`. */
  silent_mode?: boolean;
  respond_to?: "user" | "counterpart" | "device";
  /** Hold each sender's messages for this long and run one turn per window; 0 = immediate. */
  batch_window_ms?: number;
}

export interface BridgeRoute extends Required<BridgeRouteIn>, Timestamps {
  id: string;
  bridge_id: string;
  /** Derived server-side from the route agent's effective model; the per-sender-batch token cap. */
  batch_cap_tokens: number;
}

export type BridgeRoutePatch = Partial<BridgeRouteIn>;

/** One sender's pending batch on a batching route, as shown in the bridge editor. */
export interface BridgeBatchGroup {
  bridge_id: string;
  route_id: string | null;
  remote_jid: string;
  sender_name: string | null;
  count: number;
  chars: number;
  estimated_tokens: number;
  first_received_at: string;
  flush_at: string;
}

export interface BridgeBatchesResponse {
  groups: BridgeBatchGroup[];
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

export interface BridgeIgnoreIn {
  remote_jid: string;        // exact JID; '*' is rejected server-side
  label?: string | null;
}

export interface BridgeIgnore extends Required<BridgeIgnoreIn> {
  id: string;
  bridge_id: string;
  created_at: string;
}

export type ProxyMode = "off" | "manual" | "system";
export type ProxyScheme = "http" | "https";        // ADR-0012

export interface ProxyConfigStatus {
  mode: ProxyMode;
  scheme: ProxyScheme;
  host: string | null;
  port: number | null;
  username: string | null;
  password: string | null;           // SECRET_MASK ("********") when set, null when unset
  no_proxy: string | null;
  ca_bundle: string | null;          // PEM, plaintext (ADR-0012). Public cert, not masked.
  updated_at: string | null;
}

export interface ProxyConfigInput
  extends Pick<ProxyConfigStatus, "mode">, Partial<Omit<ProxyConfigStatus, "mode" | "updated_at">> {}

export interface ProxyApplyResult {
  source: "env" | "manual" | "system" | "off";
  proxyUrl: string | null;           // password redacted as "***"
  note?: string;
  caBundlePath?: string;
  caBundleCertCount?: number;
  caBundleSource?: "macos-keychain";
}

export interface ProxyConfigEnvelope {
  config: ProxyConfigStatus;
  env_override: boolean;             // true when HTTPS_PROXY env var was set at boot — DB config is ignored
  applied?: ProxyApplyResult;        // present on PUT/DELETE responses
}

/** Cookie values never appear here — only `has_cookies` and timestamps. */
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

export interface ExternalProviderInfo extends ExtensionInfo {
  label: string;
  description: string;
  credentials: IntegrationField[];
}

interface ToolSlotInfo {
  key: string;
  label?: string;
  required?: boolean;
  description?: string;
}

/** ADR-0023: the secret value never leaves the server. */
export interface ToolSecretSlotInfo extends ToolSlotInfo {
  is_set: boolean;
}

export interface ToolConfigSlotInfo extends ToolSlotInfo {
  type: "string" | "number" | "boolean";
  default?: string;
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

export interface SystemAbortResponse {
  aborted: number;
  reason: string;
}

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

export interface LangChainPackageManifest {
  package: string;
  export: string;
  category: string;
  capability: ToolCapability;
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
  toolCounts: Record<ToolCapability, number>;
  description: string;
  enabled: boolean;
  installed: boolean;
}

export interface LangChainPackageManifestInput
  extends Omit<LangChainPackageManifest, "export" | "capability">, Partial<Pick<LangChainPackageManifest, "export" | "capability">> {
  name: string;
}

interface LangChainPackageApproval {
  publisher: string;
  spec: string;
  reason: string;
}

export interface LangChainPackagePendingInstall extends LangChainPackageApproval {
  id: string;
  version: string | null;
  createdAt: string;
}

export interface LangChainPackageIntrospectedTool {
  export: string;
  name: string;
  description: string;
  requiredEnv: string[];
}

export interface LangChainPackageInstallResult extends Omit<LangChainPackageApproval, "reason"> {
  status: "installed";
  resolvedPackage: string;
  installedVersion: string | null;
  tools: LangChainPackageIntrospectedTool[];
}

export interface LangChainPackagePendingResponse extends LangChainPackageApproval {
  status: "pending";
  approvalId: string;
}

export type LangChainPackageInstallResponse = LangChainPackageInstallResult | LangChainPackagePendingResponse;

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
  capability?: ToolCapability;
  requiredEnv?: string[];
  docsUrl?: string;
}

export interface LangChainCatalogResponse {
  entries: LangChainCatalogEntry[];
}

export interface PushConfig {
  public_key: string;
  subscription_count: number;
}

export interface PushSubscriptionKeys {
  p256dh: string;
  auth: string;
}

export interface PushSubscriptionCreate {
  endpoint: string;
  keys: PushSubscriptionKeys;
  user_agent?: string;
}

export interface PushSubscriptionCreated {
  id: string;
  created: boolean;
}

export interface PushSubscriptionDeleted {
  deleted: boolean;
}
