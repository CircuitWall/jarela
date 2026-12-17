import { USAGE_STRATEGIES } from "@/lib/agents/usage-strategy";

export { USAGE_STRATEGIES };

export type EnvVarType = "int" | "string" | "bool" | "enum";

export type EnvCategory =
  | "network"      // bind, ports, HTTP request shape
  | "agent"        // run loop, retries, recursion
  | "tools"        // tool execution, sandbox, I/O caps
  | "lifecycle"    // boot, shutdown, update-check
  | "limits"       // ring buffers, page sizes
  | "logging"      // log level, sink size
  | "scheduler"    // cron tick, sweeps
  | "documents"    // doc indexer + remote sync
  | "providers"    // LLM provider selection / overrides
  | "ui";

export const ENV_CATEGORIES: readonly { id: EnvCategory; label: string }[] = [
  { id: "network", label: "Network" },
  { id: "agent", label: "Agent" },
  { id: "tools", label: "Tools" },
  { id: "lifecycle", label: "Lifecycle" },
  { id: "limits", label: "Limits" },
  { id: "logging", label: "Logging" },
  { id: "scheduler", label: "Scheduler" },
  { id: "documents", label: "Documents" },
  { id: "providers", label: "Providers" },
  { id: "ui", label: "UI" },
];

export type EnvTier = "A" | "B" | "C";

export interface EnvVarDef {
  readonly name: string;
  readonly type: EnvVarType;
  readonly default: number | string | boolean;
  readonly description: string;
  readonly category: EnvCategory;
  readonly phase?: "preflight";
  readonly tier: EnvTier;
  readonly requiresRestart: boolean;
  readonly agentWritable: boolean;
  readonly min?: number;
  readonly max?: number;
  readonly enumValues?: readonly string[];
  readonly sensitive?: boolean;
}

export const ENV_DEFAULTS = {
  port: 4312,
  hostname: "127.0.0.1",
  httpRequestTimeoutMs: 45_000,
  sseConnectTimeoutMs: 45_000,
  healthCheckTimeoutMs: 8_000,
  httpMaxAttempts: 3,
  allowPrivateFetch: false,
  recursionLimit: 200,
  llmStreamMaxMs: 10 * 60_000,
  runIdleMs: 120_000,
  runMaxMs: 20 * 60_000,
  runRegistryTtlMs: 5 * 60_000,
  runBufferSize: 4000,
  maxStallRetries: 1,
  maxTransientRetries: 1,
  maxDelegationDepth: 2,
  streamParseTripwire: 6,
  recallBudgetMs: 1500,
  warmSummaryBudgetMs: 5000,
  compactionTimeoutMs: 10 * 60_000,
  maxThreadMessages: 1000,
  maxSessionArchives: 50,
  voiceTimeoutMs: 60_000,
  imageTimeoutMs: 60_000,
  imageProvider: "google" as const,
  imageModel: "",
  fetchToolMaxBytes: 8_000_000,
  mcpRegistryTimeoutMs: 15_000,
  execMaxOutputBytes: 64_000,
  toolResultMaxBytes: 16 * 1024,
  filesMaxReadBytes: 1_000_000,
  filesMaxWriteBytes: 16_000_000,
  providerToolLimit: 512,
  toolBindBudget: 40,
  updateCheckTimeoutMs: 3_000,
  shutdownDrainMs: 10_000,
  shutdownSettleMs: 3_000,
  notificationRingSize: 50,
  screenUnlockMaxDevices: 5,
  screenUnlockDeviceTtlDays: 90,
  logsRingSize: 2000,
  logLevel: "info",
  schedulerTickMs: 30_000,
  fastRemoteSweepMs: 60_000,
  docMaxFileBytes: 10 * 1024 * 1024,
  docMaxFilesPerSource: 20_000,
  pricingLlmExtract: true,
  pricingExtractorModel: "",
  enableMockProvider: false,
  providerRateLimits: "",
  toolSafety: "mostly_safe" as const,
  hallucinationDetectorMode: "model" as const,
  hallucinationDetectorModel: "",
  modelRouterMode: "off" as const,
  modelRouterPolicy: "balanced" as const,
  usageStrategy: "balanced" as const,
  perfTelemetryEnabled: false,
  citationCheckerTailChars: 4_000,
  citationManifestMax: 50,
  terminalMaxSessions: 5,
  terminalIdleTtlMs: 600_000,
} as const;

export const HALLUCINATION_DETECTOR_MODES = ["off", "regex", "model"] as const;
export const MODEL_ROUTER_MODES = ["off", "heuristic"] as const;
export const MODEL_ROUTER_POLICIES = ["cheap", "fast", "balanced", "quality"] as const;
export const TOOL_SAFETY_VALUES = ["safe", "mostly_safe", "bypass"] as const;
export const LOG_LEVEL_VALUES = ["debug", "info", "warn", "error"] as const;
export const IMAGE_PROVIDER_VALUES = ["google", "openrouter"] as const;

type EnvVarInput = Omit<EnvVarDef, "requiresRestart" | "agentWritable">
  & Partial<Pick<EnvVarDef, "requiresRestart" | "agentWritable">>;

function inCategory(category: EnvCategory, entries: readonly Omit<EnvVarInput, "category">[]): EnvVarInput[] {
  return entries.map((entry) => ({ ...entry, category }));
}

type EnvVarOptions = Partial<Pick<EnvVarDef, "phase" | "requiresRestart" | "agentWritable" | "min" | "max" | "enumValues" | "sensitive">>;

function envVar(
  type: EnvVarType,
  name: string,
  defaultValue: EnvVarDef["default"],
  tier: EnvTier,
  description: string,
  options: EnvVarOptions = {},
): Omit<EnvVarInput, "category"> {
  return { name, type, default: defaultValue, description, tier, ...options };
}

const ENV_ENTRIES: readonly EnvVarInput[] = [
  ...inCategory("network", [
    envVar("int", "JARELA_PORT", ENV_DEFAULTS.port, "A",
      "TCP port the Next.js server binds to.",
      { phase: "preflight", requiresRestart: true, min: 1, max: 65_535 }),
    envVar("string", "JARELA_HOSTNAME", ENV_DEFAULTS.hostname, "A",
      "Bind address. 127.0.0.1 keeps the server loopback-only; 0.0.0.0 exposes it.",
      { phase: "preflight", requiresRestart: true }),
    envVar("int", "JARELA_HTTP_REQUEST_TIMEOUT_MS", ENV_DEFAULTS.httpRequestTimeoutMs, "A",
      "Per-fetch deadline for browser → server API calls.",
      { min: 1_000 }),
    envVar("int", "JARELA_SSE_CONNECT_TIMEOUT_MS", ENV_DEFAULTS.sseConnectTimeoutMs, "A",
      "How long to wait for an EventSource onopen before declaring the server unreachable.",
      { min: 1_000 }),
    envVar("int", "JARELA_HEALTH_CHECK_TIMEOUT_MS", ENV_DEFAULTS.healthCheckTimeoutMs, "B",
      "Server-status widget probe deadline.",
      { min: 500 }),
    envVar("int", "JARELA_HTTP_MAX_ATTEMPTS", ENV_DEFAULTS.httpMaxAttempts, "B",
      "Max attempts for retryable browser → server requests (network errors, 5xx, 429).",
      { min: 1, max: 10 }),
    envVar("bool", "JARELA_ALLOW_PRIVATE_FETCH", ENV_DEFAULTS.allowPrivateFetch, "A",
      "Allow agent-driven fetches to private/loopback/link-local IPs (SSRF escape hatch). Off by default; set to 1 only when running against a local mock server."),
  ]),
  ...inCategory("agent", [
    envVar("int", "JARELA_RECURSION_LIMIT", ENV_DEFAULTS.recursionLimit, "A",
      "Max LangGraph node visits per agent run before the loop is killed.",
      { min: 10 }),
    envVar("int", "JARELA_LLM_STREAM_MAX_MS", ENV_DEFAULTS.llmStreamMaxMs, "A",
      "Wall-clock deadline for one agent.stream() invocation. Set 0 to disable.",
      { min: 0 }),
    envVar("int", "JARELA_RUN_IDLE_MS", ENV_DEFAULTS.runIdleMs, "B",
      "Idle watchdog: force-finish a run if no chunk has broadcasted for this long.",
      { agentWritable: true, min: 1_000 }),
    envVar("int", "JARELA_RUN_MAX_MS", ENV_DEFAULTS.runMaxMs, "B",
      "Absolute wall-clock ceiling per run (safety net above the per-stream deadline).",
      { min: 60_000 }),
    envVar("int", "JARELA_COMPACTION_TIMEOUT_MS", ENV_DEFAULTS.compactionTimeoutMs, "B",
      "Deadline for one warm-context compaction of a thread; a late result is discarded and the thread is released.",
      { min: 30_000 }),
    envVar("int", "JARELA_RUN_REGISTRY_TTL_MS", ENV_DEFAULTS.runRegistryTtlMs, "B",
      "How long a finished run stays subscribable in the registry before TTL eviction.",
      { min: 60_000 }),
    envVar("int", "JARELA_RUN_BUFFER_SIZE", ENV_DEFAULTS.runBufferSize, "B",
      "Per-run chunk buffer cap before the oldest deltas are dropped from replay.",
      { requiresRestart: true, min: 100 }),
    envVar("int", "JARELA_MAX_STALL_RETRIES", ENV_DEFAULTS.maxStallRetries, "B",
      "Retry budget for runs killed by the idle watchdog.",
      { agentWritable: true, min: 0, max: 5 }),
    envVar("int", "JARELA_MAX_TRANSIENT_RETRIES", ENV_DEFAULTS.maxTransientRetries, "B",
      "Retry budget for transient provider failures (network/5xx/rate-limit).",
      { agentWritable: true, min: 0, max: 5 }),
    envVar("int", "JARELA_MAX_DELEGATION_DEPTH", ENV_DEFAULTS.maxDelegationDepth, "B",
      "Max depth of agent → sub-agent delegation chains.",
      { min: 0, max: 10 }),
    envVar("int", "JARELA_STREAM_PARSE_TRIPWIRE", ENV_DEFAULTS.streamParseTripwire, "C",
      "Consecutive malformed-stream-chunk threshold before the stream is failed.",
      { min: 1 }),
    envVar("int", "JARELA_RECALL_BUDGET_MS", ENV_DEFAULTS.recallBudgetMs, "C",
      "Wall-clock budget for the embedding-based recall pass before the LLM stream starts without it. Higher = more memory hits but slower first-token; lower = faster but recall silently loses on cold embedding calls.",
      { min: 0 }),
    envVar("int", "JARELA_WARM_SUMMARY_BUDGET_MS", ENV_DEFAULTS.warmSummaryBudgetMs, "C",
      "Wall-clock cap on the warm-tier conversation summary LLM call inside prepareThreadRun. Past this budget the turn proceeds with no warm summary so a slow or hung summariser provider cannot stall the entire chat session.",
      { min: 0 }),
    envVar("int", "JARELA_MAX_THREAD_MESSAGES", ENV_DEFAULTS.maxThreadMessages, "B",
      "Upper bound on retained messages per thread. /compact prunes the oldest rows past this cap so long-lived threads don't grow without limit.",
      { min: 1 }),
    envVar("int", "JARELA_MAX_SESSION_ARCHIVES", ENV_DEFAULTS.maxSessionArchives, "B",
      "Upper bound on archived session summaries per agent. /compact drops oldest sessions/<agent>/* memory rows past this cap.",
      { min: 1 }),
  ]),
  ...inCategory("tools", [
    envVar("int", "JARELA_TOOL_RESULT_MAX_BYTES", ENV_DEFAULTS.toolResultMaxBytes, "B",
      "Maximum inline tool-result size in UTF-8 bytes before offloading to a retrievable result reference. Also bounds async readback and protected proxy envelopes; it does not limit stored result size.",
      { min: 1 }),
    envVar("int", "JARELA_VOICE_TIMEOUT_MS", ENV_DEFAULTS.voiceTimeoutMs, "B",
      "Per-request timeout for provider voice (STT/TTS) calls.",
      { min: 1_000 }),
    envVar("int", "JARELA_IMAGE_TIMEOUT_MS", ENV_DEFAULTS.imageTimeoutMs, "B",
      "Per-request timeout for image-generation calls to Google or OpenRouter.",
      { min: 1_000 }),
    envVar("enum", "JARELA_IMAGE_PROVIDER", ENV_DEFAULTS.imageProvider, "B",
      "Default image-generation backend for generate_image when the call names neither a provider nor a namespaced OpenRouter model id. google uses the Google integration; openrouter uses the OpenRouter integration. No automatic failover.",
      { enumValues: IMAGE_PROVIDER_VALUES }),
    envVar("string", "JARELA_IMAGE_MODEL", ENV_DEFAULTS.imageModel, "B",
      "Default image model id for generate_image when the call does not pass one. Empty uses the backend default (gemini-2.5-flash-image for google, google/gemini-2.5-flash-image for openrouter)."),
    envVar("int", "JARELA_PROVIDER_TOOL_LIMIT", ENV_DEFAULTS.providerToolLimit, "B",
      "Maximum number of tool definitions sent to the LLM provider in one agent turn, still clamped by provider hard limits such as OpenAI-compatible APIs' 128-tool maximum. A model config may narrow this with params.max_tools; the effective limit is min(the global value, the provider hard limit, the model value). If an agent has more enabled tools than the effective limit, explicitly selected and self-configuration tools are prioritized; omitted tools appear with reason=provider_tool_limit.",
      { agentWritable: true, min: 1, max: 2048 }),
    envVar("int", "JARELA_TOOL_BIND_BUDGET", ENV_DEFAULTS.toolBindBudget, "B",
      "Maximum number of tools bound with full definitions on each agent step. Tools beyond it stay permitted and are reached through list_tools and invoke_tool, with their names listed in the prompt. Self-configuration tools and tools the agent recently called are kept first. A model config may narrow this with params.tool_bind_budget; the effective budget is min(the global value, the model value). 0 binds every pinned tool.",
      { min: 0, max: 512 }),
  ]),
  ...inCategory("providers", [
    envVar("string", "JARELA_PROVIDER_RATE_LIMITS", ENV_DEFAULTS.providerRateLimits, "B",
      'Provider-wide rate limit overrides as JSON, e.g. {"github-copilot":{"requestsPerMinute":10,"maxConcurrent":2}}. Known providers have built-in limits; unknown providers are unlimited. Use null for an unlimited dimension. Limits are shared across agents, models, and credentials; restart manually to apply changes.',
      { requiresRestart: true }),
  ]),
  ...inCategory("tools", [
    envVar("int", "JARELA_FETCH_TOOL_MAX_BYTES", ENV_DEFAULTS.fetchToolMaxBytes, "A",
      "Max body size returned by the fetch tool before truncation (8 MB by default).",
      { min: 4_096 }),
    envVar("int", "JARELA_MCP_REGISTRY_TIMEOUT_MS", ENV_DEFAULTS.mcpRegistryTimeoutMs, "B",
      "MCP upstream-registry discovery fetch timeout.",
      { min: 1_000 }),
    envVar("int", "JARELA_EXEC_MAX_OUTPUT_BYTES", ENV_DEFAULTS.execMaxOutputBytes, "B",
      "Cap on captured stdout+stderr from exec tools before truncation (64 KB by default).",
      { min: 1_024 }),
    envVar("int", "JARELA_FILES_MAX_READ_BYTES", ENV_DEFAULTS.filesMaxReadBytes, "B",
      "Max bytes returned by the read_file tool per call (1 MB by default).",
      { min: 1_024 }),
    envVar("int", "JARELA_FILES_MAX_WRITE_BYTES", ENV_DEFAULTS.filesMaxWriteBytes, "B",
      "Max bytes accepted by the write_file tool per call (16 MB by default).",
      { min: 1_024 }),
    envVar("enum", "JARELA_TOOL_SAFETY", ENV_DEFAULTS.toolSafety, "A",
      "Tool sandbox tier: safe (read-only), mostly_safe (default), bypass (full local exec).",
      { requiresRestart: true, enumValues: TOOL_SAFETY_VALUES }),
  ]),
  ...inCategory("lifecycle", [
    envVar("int", "JARELA_UPDATE_CHECK_TIMEOUT_MS", ENV_DEFAULTS.updateCheckTimeoutMs, "C",
      "Deadline for the daily GitHub release-tag probe.",
      { min: 500 }),
    envVar("int", "JARELA_SHUTDOWN_DRAIN_MS", ENV_DEFAULTS.shutdownDrainMs, "B",
      "Hard timeout for graceful-shutdown drain before forced exit.",
      { requiresRestart: true, min: 500 }),
    envVar("int", "JARELA_SHUTDOWN_SETTLE_MS", ENV_DEFAULTS.shutdownSettleMs, "B",
      "Wait budget for in-flight runs to settle during graceful shutdown.",
      { requiresRestart: true, min: 0 }),
    envVar("bool", "JARELA_DISABLE_UPDATE_CHECK", false, "B",
      "Skip the daily update probe entirely."),
    envVar("bool", "JARELA_SKIP_INSTANCE_LOCK", false, "C",
      "Bypass the single-instance PID-lock guard at boot. Reserved for dev-loop recovery; running two processes against the same SQLite DB corrupts state.",
      { phase: "preflight", requiresRestart: true }),
  ]),
  ...inCategory("limits", [
    envVar("int", "JARELA_NOTIFICATION_RING_SIZE", ENV_DEFAULTS.notificationRingSize, "C",
      "How many recent notification events the bus keeps for replay.",
      { requiresRestart: true, min: 10 }),
    // Security limit, so it is deliberately not agentWritable (ADR-0155). Read when a device enrols, so no restart.
    envVar("int", "JARELA_SCREEN_UNLOCK_MAX_DEVICES", ENV_DEFAULTS.screenUnlockMaxDevices, "B",
      "How many phones may be enrolled for Face ID unlock of the idle screen lock. Lowering it revokes nothing; it only refuses new enrolments.",
      { min: 1 }),
    // Security lifecycle, so not agentWritable (ADR-0155). Read whenever a device enrols or unlocks.
    envVar("int", "JARELA_SCREEN_UNLOCK_DEVICE_TTL_DAYS", ENV_DEFAULTS.screenUnlockDeviceTtlDays, "B",
      "Days an enrolled phone may go unused before it is removed from Face ID unlock of the idle screen lock. A used device keeps itself alive.",
      { min: 1 }),
  ]),
  ...inCategory("logging", [
    envVar("int", "JARELA_LOGS_RING_SIZE", ENV_DEFAULTS.logsRingSize, "B",
      "Server-log ring buffer cap (entries kept for the Logs panel + /api/v1/logs).",
      { requiresRestart: true, min: 100 }),
    envVar("enum", "JARELA_LOG_LEVEL", ENV_DEFAULTS.logLevel, "B",
      "Minimum level captured into the Logs panel ring (terminal output is never filtered).",
      { agentWritable: true, enumValues: LOG_LEVEL_VALUES }),
  ]),
  ...inCategory("scheduler", [
    envVar("int", "JARELA_SCHEDULER_TICK_MS", ENV_DEFAULTS.schedulerTickMs, "B",
      "Cron-driven background scheduler tick interval.",
      { requiresRestart: true, min: 1_000 }),
    envVar("int", "JARELA_FAST_REMOTE_SWEEP_MS", ENV_DEFAULTS.fastRemoteSweepMs, "B",
      "Polling interval for remote document sources (Confluence/Jira/Mail/GitHub).",
      { min: 5_000 }),
  ]),
  ...inCategory("documents", [
    envVar("int", "JARELA_DOC_MAX_FILE_BYTES", ENV_DEFAULTS.docMaxFileBytes, "A",
      "Max single-file size the document indexer will ingest (10 MiB by default).",
      { min: 1_024 }),
    envVar("int", "JARELA_DOC_MAX_FILES_PER_SOURCE", ENV_DEFAULTS.docMaxFilesPerSource, "A",
      "Cap on total files indexed from one source (20,000 by default).",
      { min: 10 }),
    envVar("bool", "JARELA_PRICING_LLM_EXTRACT", ENV_DEFAULTS.pricingLlmExtract, "C",
      "Use an LLM to extract per-model rates from vendor pricing HTML when scraping. Set to 0 to disable LLM extraction (pricing falls back to known-rates only)."),
    envVar("string", "JARELA_PRICING_EXTRACTOR_MODEL", ENV_DEFAULTS.pricingExtractorModel, "C",
      "Model config name to use as the pricing-page extractor. Empty = the default model config. Pick a fast/cheap model with good HTML → JSON ability."),
  ]),
  ...inCategory("providers", [
    envVar("bool", "JARELA_ENABLE_MOCK_PROVIDER", ENV_DEFAULTS.enableMockProvider, "C",
      "Register the in-process mock LLM provider as a selectable backend. Off by default so production deployments never expose it. Tests / offline dev set this."),
  ]),
  ...inCategory("agent", [
    envVar("enum", "JARELA_HALLUCINATION_DETECTOR_MODE", ENV_DEFAULTS.hallucinationDetectorMode, "B",
      "Action-claim check. 'off' = disabled. 'regex' = fast, free pattern check. 'model' = compare read/write claims with bounded tool and recent-turn evidence and audit citations when enabled in the same model call (default). These are heuristics, not proof. Regex and off do not run a model citation audit. Uses the enabled workspace Default model when no model name is configured; falls back to regex if none is available.",
      { enumValues: HALLUCINATION_DETECTOR_MODES }),
    envVar("string", "JARELA_HALLUCINATION_DETECTOR_MODEL", ENV_DEFAULTS.hallucinationDetectorModel, "B",
      "Optional saved model config name (from Models settings) for the action-claim check. A fast/cheap model is recommended. If empty, uses the enabled workspace Default model. If the check is set to 'model' but no valid model is available, it falls back to regex."),
    envVar("enum", "JARELA_MODEL_ROUTER_MODE", ENV_DEFAULTS.modelRouterMode, "B",
      "Pre-run model router. 'off' keeps today's explicit-or-default model resolution. 'heuristic' chooses a saved model per turn using capability, cost, speed, and cache-affinity heuristics before the agent run starts.",
      { enumValues: MODEL_ROUTER_MODES }),
    envVar("enum", "JARELA_MODEL_ROUTER_POLICY", ENV_DEFAULTS.modelRouterPolicy, "B",
      "Optimization policy for the heuristic model router. 'cheap' minimizes spend, 'fast' biases low-latency families, 'balanced' trades off speed/cost/capability, and 'quality' escalates more readily to stronger models.",
      { enumValues: MODEL_ROUTER_POLICIES }),
    envVar("enum", "JARELA_USAGE_STRATEGY", ENV_DEFAULTS.usageStrategy, "B",
      "Global usage strategy. 'cost_saving' favors cheaper routing, smaller context/output budgets, and concise replies; 'fast' favors low-latency routing and compact prompts; 'balanced' preserves existing settings; 'high_reasoning' favors quality routing and deeper analysis.",
      { enumValues: USAGE_STRATEGIES }),
  ]),
  ...inCategory("logging", [
    envVar("bool", "JARELA_PERF_TELEMETRY_ENABLED", ENV_DEFAULTS.perfTelemetryEnabled, "B",
      "Enable local-only run-performance telemetry logs (queue/prep/TTFT/stream/total). No external export."),
  ]),
  ...inCategory("agent", [
    envVar("int", "JARELA_CITATION_CHECKER_TAIL_CHARS", ENV_DEFAULTS.citationCheckerTailChars, "B",
      "Deprecated: no longer used by the unified action and citation audit, which uses a shared bounded excerpt.",
      { min: 0 }),
    envVar("int", "JARELA_CITATION_MANIFEST_MAX", ENV_DEFAULTS.citationManifestMax, "B",
      "Max numbered sources shown to agents with citation_strictness != 'off' as the citation manifest (most-recent N visited via tools in this thread, plus memory items and prior assistant turns). Agent cites a source by writing the marker [N] inline. 0 disables the manifest (agent will be told no sources are available to cite).",
      { min: 0 }),
    envVar("int", "JARELA_TERMINAL_MAX_SESSIONS", ENV_DEFAULTS.terminalMaxSessions, "B",
      "Max number of concurrent persistent terminal sessions. New session attempts beyond this limit are rejected.",
      { min: 1, max: 50 }),
    envVar("int", "JARELA_TERMINAL_IDLE_TTL_MS", ENV_DEFAULTS.terminalIdleTtlMs, "B",
      "Idle TTL for persistent terminal sessions. Sessions idle longer than this are automatically closed.",
      { min: 60_000 }),
  ]),
];

export const ENV_SCHEMA: readonly EnvVarDef[] = ENV_ENTRIES.map((entry) => ({
  requiresRestart: false,
  agentWritable: false,
  ...entry,
}));

const SCHEMA_BY_NAME = new Map<string, EnvVarDef>(
  ENV_SCHEMA.map((entry) => [entry.name, entry] as const),
);

export function envSchemaByName(): ReadonlyMap<string, EnvVarDef> {
  return SCHEMA_BY_NAME;
}

export function envSchemaList(): readonly EnvVarDef[] {
  return ENV_SCHEMA;
}
