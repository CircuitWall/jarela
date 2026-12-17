import { getDataDir } from "@/lib/db/data-dir";
import { getAppName, getAppDescription, getAppIssueUrl } from "./app-config";
import {
  ENV_DEFAULTS,
  HALLUCINATION_DETECTOR_MODES,
  IMAGE_PROVIDER_VALUES,
  LOG_LEVEL_VALUES,
  MODEL_ROUTER_MODES,
  MODEL_ROUTER_POLICIES,
} from "./schema";
import { parseUsageStrategy as parseCanonicalUsageStrategy, type UsageStrategy } from "@/lib/agents/usage-strategy";
import { getOrCreateGlobal } from "@/lib/utils/global-state";
import { join } from "node:path";
import { homedir } from "node:os";

function parsePositiveInt(value: string | undefined, fallback: number): number {
  if (!value) return fallback;
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
}

function parseNonNegativeInt(value: string | undefined, fallback: number): number {
  if (value === undefined) return fallback;
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : fallback;
}

function parsePort(value: string | undefined, fallback: number): number {
  const n = parsePositiveInt(value, fallback);
  return n >= 1 && n <= 65_535 ? n : fallback;
}

function parseBool(value: string | undefined, fallback: boolean): boolean {
  if (value === undefined) return fallback;
  const v = value.trim().toLowerCase();
  if (v === "1" || v === "true") return true;
  if (v === "0" || v === "false") return false;
  return fallback;
}

function parseEnum<T extends string>(value: string | undefined, allowed: readonly T[], fallback: T): T {
  if (!value) return fallback;
  const v = value.trim().toLowerCase();
  return (allowed as readonly string[]).includes(v) ? (v as T) : fallback;
}

function parseUsageStrategy(value: string | undefined, fallback: UsageStrategy): UsageStrategy {
  return parseCanonicalUsageStrategy(value?.trim().toLowerCase()) ?? fallback;
}

const configState = getOrCreateGlobal("__jarela_runtime_config_snapshot", () => ({ value: null as JarelaConfig | null }));

function expandHome(p: string): string {
  return p.startsWith("~") ? p.replace(/^~/, homedir()) : p;
}

export type JarelaConfig = Readonly<ReturnType<typeof readConfig>>;

function readConfig() {
  const env = process.env;
  const dataDir = getDataDir();
  return {
    port: parsePort(env.JARELA_PORT ?? env.PORT, ENV_DEFAULTS.port),
    hostname: (env.JARELA_HOSTNAME ?? env.HOSTNAME ?? ENV_DEFAULTS.hostname).trim() || ENV_DEFAULTS.hostname,
    dataDir,
    toolsDir: env.JARELA_TOOLS_DIR ? expandHome(env.JARELA_TOOLS_DIR) : join(dataDir, "tools"),
    httpRequestTimeoutMs: parsePositiveInt(env.JARELA_HTTP_REQUEST_TIMEOUT_MS, ENV_DEFAULTS.httpRequestTimeoutMs),
    sseConnectTimeoutMs: parsePositiveInt(env.JARELA_SSE_CONNECT_TIMEOUT_MS, ENV_DEFAULTS.sseConnectTimeoutMs),
    healthCheckTimeoutMs: parsePositiveInt(env.JARELA_HEALTH_CHECK_TIMEOUT_MS, ENV_DEFAULTS.healthCheckTimeoutMs),
    httpMaxAttempts: parsePositiveInt(env.JARELA_HTTP_MAX_ATTEMPTS, ENV_DEFAULTS.httpMaxAttempts),
    allowPrivateFetch: parseBool(env.JARELA_ALLOW_PRIVATE_FETCH, ENV_DEFAULTS.allowPrivateFetch),

    recursionLimit: parsePositiveInt(env.JARELA_RECURSION_LIMIT, ENV_DEFAULTS.recursionLimit),
    llmStreamMaxMs: parseNonNegativeInt(env.JARELA_LLM_STREAM_MAX_MS, ENV_DEFAULTS.llmStreamMaxMs),
    runIdleMs: parsePositiveInt(env.JARELA_RUN_IDLE_MS, ENV_DEFAULTS.runIdleMs),
    runMaxMs: parsePositiveInt(env.JARELA_RUN_MAX_MS, ENV_DEFAULTS.runMaxMs),
    runRegistryTtlMs: parsePositiveInt(env.JARELA_RUN_REGISTRY_TTL_MS, ENV_DEFAULTS.runRegistryTtlMs),
    runBufferSize: parsePositiveInt(env.JARELA_RUN_BUFFER_SIZE, ENV_DEFAULTS.runBufferSize),
    maxStallRetries: parseNonNegativeInt(env.JARELA_MAX_STALL_RETRIES, ENV_DEFAULTS.maxStallRetries),
    maxTransientRetries: parseNonNegativeInt(env.JARELA_MAX_TRANSIENT_RETRIES, ENV_DEFAULTS.maxTransientRetries),
    maxDelegationDepth: parseNonNegativeInt(env.JARELA_MAX_DELEGATION_DEPTH, ENV_DEFAULTS.maxDelegationDepth),
    streamParseTripwire: parsePositiveInt(env.JARELA_STREAM_PARSE_TRIPWIRE, ENV_DEFAULTS.streamParseTripwire),
    recallBudgetMs: parseNonNegativeInt(env.JARELA_RECALL_BUDGET_MS, ENV_DEFAULTS.recallBudgetMs),
    warmSummaryBudgetMs: parseNonNegativeInt(env.JARELA_WARM_SUMMARY_BUDGET_MS, ENV_DEFAULTS.warmSummaryBudgetMs),
    compactionTimeoutMs: parsePositiveInt(env.JARELA_COMPACTION_TIMEOUT_MS, ENV_DEFAULTS.compactionTimeoutMs),
    maxThreadMessages: parsePositiveInt(env.JARELA_MAX_THREAD_MESSAGES, ENV_DEFAULTS.maxThreadMessages),
    maxSessionArchives: parsePositiveInt(env.JARELA_MAX_SESSION_ARCHIVES, ENV_DEFAULTS.maxSessionArchives),

    voiceTimeoutMs: parsePositiveInt(env.JARELA_VOICE_TIMEOUT_MS, ENV_DEFAULTS.voiceTimeoutMs),
    imageTimeoutMs: parsePositiveInt(env.JARELA_IMAGE_TIMEOUT_MS, ENV_DEFAULTS.imageTimeoutMs),
    imageProvider: parseEnum(env.JARELA_IMAGE_PROVIDER, IMAGE_PROVIDER_VALUES, ENV_DEFAULTS.imageProvider),
    imageModel: (env.JARELA_IMAGE_MODEL ?? "").trim(),
    fetchToolMaxBytes: parsePositiveInt(env.JARELA_FETCH_TOOL_MAX_BYTES, ENV_DEFAULTS.fetchToolMaxBytes),
    mcpRegistryTimeoutMs: parsePositiveInt(env.JARELA_MCP_REGISTRY_TIMEOUT_MS, ENV_DEFAULTS.mcpRegistryTimeoutMs),
    execMaxOutputBytes: parsePositiveInt(env.JARELA_EXEC_MAX_OUTPUT_BYTES, ENV_DEFAULTS.execMaxOutputBytes),
    toolResultMaxBytes: parsePositiveInt(env.JARELA_TOOL_RESULT_MAX_BYTES, ENV_DEFAULTS.toolResultMaxBytes),
    filesMaxReadBytes: parsePositiveInt(env.JARELA_FILES_MAX_READ_BYTES, ENV_DEFAULTS.filesMaxReadBytes),
    filesMaxWriteBytes: parsePositiveInt(env.JARELA_FILES_MAX_WRITE_BYTES, ENV_DEFAULTS.filesMaxWriteBytes),
    providerToolLimit: parsePositiveInt(env.JARELA_PROVIDER_TOOL_LIMIT, ENV_DEFAULTS.providerToolLimit),
    toolBindBudget: parseNonNegativeInt(env.JARELA_TOOL_BIND_BUDGET, ENV_DEFAULTS.toolBindBudget),

    updateCheckTimeoutMs: parsePositiveInt(env.JARELA_UPDATE_CHECK_TIMEOUT_MS, ENV_DEFAULTS.updateCheckTimeoutMs),
    shutdownDrainMs: parsePositiveInt(env.JARELA_SHUTDOWN_DRAIN_MS, ENV_DEFAULTS.shutdownDrainMs),
    shutdownSettleMs: parseNonNegativeInt(env.JARELA_SHUTDOWN_SETTLE_MS, ENV_DEFAULTS.shutdownSettleMs),
    disableUpdateCheck: parseBool(env.JARELA_DISABLE_UPDATE_CHECK, false),

    notificationRingSize: parsePositiveInt(env.JARELA_NOTIFICATION_RING_SIZE, ENV_DEFAULTS.notificationRingSize),
    // parsePositiveInt floors, so "0.5" would become 0 and refuse every enrolment; never go below 1.
    screenUnlockMaxDevices: Math.max(1, parsePositiveInt(env.JARELA_SCREEN_UNLOCK_MAX_DEVICES, ENV_DEFAULTS.screenUnlockMaxDevices)),
    // Same floor as above: "0.4" would floor to 0 and expire every device immediately.
    screenUnlockDeviceTtlDays: Math.max(1, parsePositiveInt(env.JARELA_SCREEN_UNLOCK_DEVICE_TTL_DAYS, ENV_DEFAULTS.screenUnlockDeviceTtlDays)),

    logsRingSize: parsePositiveInt(env.JARELA_LOGS_RING_SIZE, ENV_DEFAULTS.logsRingSize),
    logLevel: parseEnum(env.JARELA_LOG_LEVEL, LOG_LEVEL_VALUES, ENV_DEFAULTS.logLevel),
    perfTelemetryEnabled: parseBool(env.JARELA_PERF_TELEMETRY_ENABLED, ENV_DEFAULTS.perfTelemetryEnabled),

    schedulerTickMs: parsePositiveInt(env.JARELA_SCHEDULER_TICK_MS, ENV_DEFAULTS.schedulerTickMs),
    fastRemoteSweepMs: parsePositiveInt(env.JARELA_FAST_REMOTE_SWEEP_MS, ENV_DEFAULTS.fastRemoteSweepMs),

    docMaxFileBytes: parsePositiveInt(env.JARELA_DOC_MAX_FILE_BYTES, ENV_DEFAULTS.docMaxFileBytes),
    docMaxFilesPerSource: parsePositiveInt(env.JARELA_DOC_MAX_FILES_PER_SOURCE, ENV_DEFAULTS.docMaxFilesPerSource),
    pricingLlmExtract: parseBool(env.JARELA_PRICING_LLM_EXTRACT, ENV_DEFAULTS.pricingLlmExtract),
    pricingExtractorModel: (env.JARELA_PRICING_EXTRACTOR_MODEL ?? ENV_DEFAULTS.pricingExtractorModel).trim(),

    enableMockProvider: parseBool(env.JARELA_ENABLE_MOCK_PROVIDER, ENV_DEFAULTS.enableMockProvider),
    providerRateLimits: (env.JARELA_PROVIDER_RATE_LIMITS ?? ENV_DEFAULTS.providerRateLimits).trim(),

    hallucinationDetectorMode: parseEnum(
      env.JARELA_HALLUCINATION_DETECTOR_MODE,
      HALLUCINATION_DETECTOR_MODES,
      ENV_DEFAULTS.hallucinationDetectorMode,
    ),
    hallucinationDetectorModel: (env.JARELA_HALLUCINATION_DETECTOR_MODEL ?? ENV_DEFAULTS.hallucinationDetectorModel).trim(),
    modelRouterMode: parseEnum(env.JARELA_MODEL_ROUTER_MODE, MODEL_ROUTER_MODES, ENV_DEFAULTS.modelRouterMode),
    modelRouterPolicy: parseEnum(env.JARELA_MODEL_ROUTER_POLICY, MODEL_ROUTER_POLICIES, ENV_DEFAULTS.modelRouterPolicy),
    usageStrategy: parseUsageStrategy(env.JARELA_USAGE_STRATEGY, ENV_DEFAULTS.usageStrategy),
    citationCheckerTailChars: parseNonNegativeInt(env.JARELA_CITATION_CHECKER_TAIL_CHARS, ENV_DEFAULTS.citationCheckerTailChars),
    citationManifestMax: parseNonNegativeInt(env.JARELA_CITATION_MANIFEST_MAX, ENV_DEFAULTS.citationManifestMax),
    terminalMaxSessions: parsePositiveInt(env.JARELA_TERMINAL_MAX_SESSIONS, ENV_DEFAULTS.terminalMaxSessions),
    terminalIdleTtlMs: parsePositiveInt(env.JARELA_TERMINAL_IDLE_TTL_MS, ENV_DEFAULTS.terminalIdleTtlMs),

    appName: getAppName(),
    appDescription: getAppDescription(),
    issueUrl: getAppIssueUrl(),
  };
}

export function getConfig(): JarelaConfig {
  configState.value ??= readConfig();
  return configState.value;
}

export function resetConfigCache(): void {
  configState.value = null;
}
