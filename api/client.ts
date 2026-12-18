import type { DocumentRecallPolicy } from "@/lib/documents/recall-policy";
import type { VoiceProviderCatalogResponse } from "@/lib/voice/constants";
import type { ImageCatalogResponse } from "@/lib/tools/web/image-catalog";
import type {
  WorkflowRun,
  WorkflowCreate,
  WorkflowMutation,
  AccessWhitelistEntry,
  AgentConfig,
  AgentConfigIn,
  AllowedSiteStatus,
  Bridge,
  BridgeBatchesResponse,
  BridgeChat,
  BridgeChatsResponse,
  BridgeIgnore,
  BridgeIgnoreIn,
  BridgeIn,
  BridgeLiveStatus,
  BridgeModuleInfo,
  BridgePatch,
  BridgeRoute,
  BridgeRouteIn,
  BridgeRoutePatch,
  CatalogModel,
  DashboardCurrencyInfo,
  DashboardMetrics,
  DashboardPricingRefreshResult,
  DashboardPricingTaskStatus,
  DefaultLangChainPackageInfo,
  DependencyInstallOutcomeInfo,
  DependencyResolutionInfo,
  BrowserActivateResponse,
  BrowserHistoryResponse,
  BrowserExtensionStatus,
  BrowserTabsResponse,
  CodexDelegateJobStatus,
  ArtifactCleanupResponse,
  ArtifactLifecycleResponse,
  ArtifactLifecycleSettings,
  ContentPart,
  EnvAllowlistConfig,
  EnvSyncResult,
  ExtensionsListResponse,
  IntegrationsListResponse,
  IntegrationStatus,
  McpRegistryEntry,
  McpServer,
  McpServerIn,
  MemoryPolicy,
  OptionalPackagesResponse,
  PendingAction,
  ProxyConfigEnvelope,
  ProxyConfigInput,
  PushConfig,
  PushSubscriptionCreate,
  PushSubscriptionCreated,
  PushSubscriptionDeleted,
  ScheduledTask,
  SystemAbortResponse,
  SystemRestartResponse,
  TailscaleStatus,
  ThreadActivity,
  ThreadContextPin,
  Watcher,
  DocumentSource,
  DocumentSourceIn,
  DocumentSourcePatch,
  DocumentSettings,
  DocumentReindexResult,
  DocumentSearchResponse,
  DocumentIndexLifecyclePatch,
  DocumentIndexLifecycleResponse,
  DocumentIndexMaintenanceAccepted,
  DocumentIndexMaintenanceAction,
  DreamingOverview,
  DreamingPatch,
  DreamTrigger,
  DreamTriggerResponse,
  SkillWithContent,
  SkillListResponse,
  SkillRepo,
  SkillRepoIn,
  SkillRepoPatch,
  MemoryItem,
  MemorySearchHit,
  ModelConfig,
  ModelConfigIn,
  ModelConfigPatch,
  Credential,
  CredentialIn,
  StreamOptions,
  ToolInfo,
  ToolPolicy,
  ToolSecretSlotInfo,
  ToolConfigSlotInfo,
  TaskAssignment,
  ThreadDetail,
  ThreadMetadata,
  ThreadSummary,
  UserProfile,
  BuiltinToolCategoryInfo,
  Harness,
  HarnessIn,
  HarnessListResponse,
  HarnessPatch,
  LangChainCatalogResponse,
  LangChainPackageInstallResponse,
  LangChainPackageListResponse,
  LangChainPackageLoadResult,
  LangChainPackageManifestCreateResult,
  LangChainPackageManifestInput,
  LangChainPackageManifestRecord,
  LangChainPackagePendingInstall,
  VersionAdoptionAction,
  VersionAdoptionState,
} from "./types";
import { runtimeConfig } from "./runtime-config";
import { reportServerActivity } from "./health";

const BASE = "/api/v1";

const LIST_TTL_MS = 30_000;
const RUN_BODY_PREFLIGHT_LIMIT_BYTES = 9_000_000;

const textEncoder = new TextEncoder();
const enc = encodeURIComponent;

type ImagePart = Extract<ContentPart, { type: "image" }>;
type ImageRef = Extract<ContentPart, { type: "image_ref" }>;
type FileRef = Extract<ContentPart, { type: "file_ref" }>;
type Deleted = { deleted: boolean };
type RequestOptions = RequestInit & { timeoutMs?: number; startup?: boolean; allowConflict?: boolean };
type RunPayload = {
  message: string;
  stream_options?: StreamOptions;
  attachments?: ContentPart[];
  hot_since_seq?: number | null;
  channels?: string[];
  message_metadata?: Record<string, unknown>;
};

interface ValueCache<T> {
  data: T | null;
  fetchedAt: number;
  inflight: Promise<T> | null;
  requestId: number;
  revision: number;
}

type ListCache<T> = ValueCache<T[]>;

function emptyCache<T>(): ValueCache<T> {
  return { data: null, fetchedAt: 0, inflight: null, requestId: 0, revision: 0 };
}

function cloneRows<T>(rows: T[]): T[] {
  return rows.map((row) => ({ ...row }));
}

function writeListCache<T>(cache: ListCache<T>, rows: T[]): T[] {
  return cloneRows(writeValueCache(cache, cloneRows(rows)));
}

function writeValueCache<T>(cache: ValueCache<T>, value: T): T {
  cache.requestId += 1;
  cache.revision += 1;
  cache.data = value;
  cache.fetchedAt = Date.now();
  cache.inflight = null;
  return value;
}

function invalidateCache<T>(cache: ValueCache<T>): void {
  cache.requestId += 1;
  cache.revision += 1;
  cache.data = null;
  cache.fetchedAt = 0;
  cache.inflight = null;
}

function emit(event: string): void {
  if (typeof window !== "undefined") window.dispatchEvent(new CustomEvent(event));
}

async function errorBody(res: Response): Promise<{ code?: string; error?: string }> {
  try { return (await res.json()) as { code?: string; error?: string }; } catch { return {}; }
}

async function attachmentResponse<T>(res: Response): Promise<T> {
  if (!res.ok) {
    const body = await errorBody(res);
    throw new Error(`${res.status} ${body.error ?? res.statusText}`);
  }
  return res.json() as Promise<T>;
}

async function uploadImageAttachment(part: ImagePart, signal: AbortSignal): Promise<ImageRef> {
  const res = await fetch(`${BASE}/attachments/images`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ media_type: part.media_type, data: part.data }),
    signal,
  });
  return attachmentResponse<ImageRef>(res);
}

export async function uploadImageFile(file: File, signal?: AbortSignal): Promise<ImageRef> {
  return uploadAttachmentFile<ImageRef>(file, "/attachments/images", signal);
}

export async function uploadBinaryFile(file: File, signal?: AbortSignal): Promise<FileRef> {
  return uploadAttachmentFile<FileRef>(file, "/attachments/files", signal);
}

async function uploadAttachmentFile<T extends ImageRef | FileRef>(
  file: File,
  path: "/attachments/images" | "/attachments/files",
  signal?: AbortSignal,
): Promise<T> {
  const form = new FormData();
  form.append("file", file, file.name);
  const res = await fetch(`${BASE}${path}`, { method: "POST", body: form, signal });
  return attachmentResponse<T>(res);
}

const isInlineImagePart = (part: ContentPart): part is ImagePart => part.type === "image";

async function externalizeRunAttachmentsIfNeeded(payload: RunPayload, signal: AbortSignal): Promise<RunPayload> {
  const attachments = payload.attachments;
  if (!attachments?.some(isInlineImagePart)) return payload;
  if (textEncoder.encode(JSON.stringify(payload)).byteLength < RUN_BODY_PREFLIGHT_LIMIT_BYTES) return payload;

  const externalized: ContentPart[] = [];
  for (const part of attachments) {
    externalized.push(isInlineImagePart(part) ? await uploadImageAttachment(part, signal) : part);
  }
  return { ...payload, attachments: externalized };
}

const agentListCache: ListCache<AgentConfig> = emptyCache();
const modelListCache: ListCache<ModelConfig> = emptyCache();
const taskListCache: ListCache<TaskAssignment> = emptyCache();
const toolListCache: ListCache<ToolInfo> = emptyCache();
const toolListWithDisabledCache: ListCache<ToolInfo> = emptyCache();
const integrationCredentialCache: ListCache<Credential> = emptyCache();
const integrationListCache: ValueCache<IntegrationsListResponse> = emptyCache();
const harnessListCache: ValueCache<HarnessListResponse> = emptyCache();
const recentAssistantRepliesCache: ValueCache<Array<{ agent_id: string; content: string }>> = emptyCache();
let recentAssistantRepliesListenerInstalled = false;

function loadRecentAssistantReplies() {
  return cachedValue(recentAssistantRepliesCache, () =>
    request<Array<{ agent_id: string; content: string }>>("/agents/recent-replies"),
  );
}

function watchRecentAssistantReplies() {
  if (typeof window === "undefined" || recentAssistantRepliesListenerInstalled) return;
  recentAssistantRepliesListenerInstalled = true;
  window.addEventListener("jarela:thread-updated", () => {
    invalidateCache(recentAssistantRepliesCache);
    void loadRecentAssistantReplies().catch(() => {});
  });
}

function setNotifyingListCache<T>(cache: ListCache<T>, rows: T[], event: string, notify: boolean): T[] {
  const snap = writeListCache(cache, rows);
  if (notify) emit(event);
  return cloneRows(snap);
}

function setAgentListCache(rows: AgentConfig[], notify = true): AgentConfig[] {
  return setNotifyingListCache(agentListCache, rows, "jarela:agents-changed", notify);
}

function setModelListCache(rows: ModelConfig[], notify = true): ModelConfig[] {
  return setNotifyingListCache(modelListCache, rows, "jarela:models-changed", notify);
}

function setTaskListCache(rows: TaskAssignment[], notify = true): TaskAssignment[] {
  return setNotifyingListCache(taskListCache, rows, "jarela:tasks-changed", notify);
}

function patchAgentList(update: (rows: AgentConfig[]) => AgentConfig[]): void {
  if (agentListCache.data) setAgentListCache(update(agentListCache.data));
  emit("jarela:agents-changed");
}

function patchModelList(update?: (rows: ModelConfig[]) => ModelConfig[]): void {
  if (update && modelListCache.data) setModelListCache(update(modelListCache.data));
  else invalidateCache(modelListCache);
  emit("jarela:models-changed");
}

function patchTaskList(update: (rows: TaskAssignment[]) => TaskAssignment[]): void {
  if (taskListCache.data) setTaskListCache(update(taskListCache.data));
  else emit("jarela:tasks-changed");
}

function invalidateToolListCache(): void {
  invalidateCache(toolListCache);
  invalidateCache(toolListWithDisabledCache);
  emit("jarela:tools-changed");
}

function credentialsChanged(): void {
  invalidateCache(integrationCredentialCache);
  emit("jarela:credentials-changed");
}

async function thenRun<T>(pending: Promise<T>, after: () => void): Promise<T> {
  const result = await pending;
  after();
  return result;
}

const invalidatingTools = <T>(pending: Promise<T>) => thenRun(pending, invalidateToolListCache);
const invalidatingHarnesses = <T>(pending: Promise<T>) => thenRun(pending, () => invalidateCache(harnessListCache));
const invalidatingIntegrations = <T>(pending: Promise<T>) => thenRun(pending, () => invalidateCache(integrationListCache));

function cachedRead<T>(
  cache: ValueCache<T>,
  fetchFn: () => Promise<T>,
  setCache: (value: T, notify?: boolean) => T,
  copy: (value: T) => T,
  force: boolean,
): Promise<T> {
  const now = Date.now();
  if (!force && cache.data !== null && now - cache.fetchedAt < LIST_TTL_MS) {
    return Promise.resolve(copy(cache.data));
  }
  if (!force && cache.inflight) return cache.inflight;
  const requestId = ++cache.requestId;
  const revision = cache.revision;
  let req: Promise<T>;
  req = fetchFn()
    .then((value): T | Promise<T> => {
      if (cache.requestId !== requestId || cache.revision !== revision) {
        const latestRequest = cache.inflight;
        if (latestRequest && latestRequest !== req) return latestRequest;
        if (cache.data !== null) return copy(cache.data);
        return cachedRead(cache, fetchFn, setCache, copy, true);
      }
      return setCache(value, false);
    })
    .catch((err) => {
      // Never keep a rejected inflight promise, or every later caller sees the stale failure.
      if (cache.inflight === req) cache.inflight = null;
      throw err;
    });
  cache.inflight = req;
  return req;
}

function cachedList<T>(
  cache: ListCache<T>,
  fetchFn: () => Promise<T[]>,
  setCache: (rows: T[], notify?: boolean) => T[],
  force: boolean,
): Promise<T[]> {
  return cachedRead(cache, fetchFn, setCache, cloneRows, force);
}

function cachedValue<T>(cache: ValueCache<T>, fetchFn: () => Promise<T>): Promise<T> {
  return cachedRead(cache, fetchFn, (value) => writeValueCache(cache, value), (value) => value, false);
}

function isRetryable(err: unknown, status?: number): boolean {
  if (status !== undefined) return status >= 500 || status === 429;
  if (err instanceof DOMException && err.name === "AbortError") return false;
  return true;
}

async function parseJsonResponse<T>(res: Response): Promise<T> {
  const bytes = await res.arrayBuffer();
  const body = new Uint8Array(bytes);
  const isGzip = body[0] === 0x1f && body[1] === 0x8b;
  if (!isGzip) return JSON.parse(new TextDecoder().decode(body)) as T;

  const source = new Response(body).body;
  if (!source) throw new Error("Unable to read gzip response body");
  const stream = source.pipeThrough(new DecompressionStream("gzip"));
  return JSON.parse(await new Response(stream).text()) as T;
}

const STARTUP_TTL_MS = 5_000;
const startupReads = new Map<string, { promise: Promise<unknown>; settledAt: number | null }>();

function startupRead<T>(path: string): Promise<T> {
  const now = Date.now();
  for (const [key, entry] of startupReads) {
    if (entry.settledAt !== null && (now < entry.settledAt || now - entry.settledAt >= STARTUP_TTL_MS)) {
      startupReads.delete(key);
    }
  }
  const cached = startupReads.get(path);
  if (cached) return cached.promise.then((value) => structuredClone(value as T));
  const oldestKey = startupReads.keys().next().value;
  if (startupReads.size >= 16 && oldestKey !== undefined) startupReads.delete(oldestKey);
  const entry = { promise: Promise.resolve<unknown>(undefined), settledAt: null as number | null };
  entry.promise = request<T>(path, { startup: true }).then((value) => {
    entry.settledAt = Date.now();
    return value;
  }).catch((error: unknown) => {
    if (startupReads.get(path) === entry) startupReads.delete(path);
    throw error;
  });
  startupReads.set(path, entry);
  return entry.promise.then((value) => structuredClone(value as T));
}

const readMaybeStartup = <T>(path: string, startup?: boolean) =>
  startup ? startupRead<T>(path) : request<T>(path);

function dispatchLockEvent(error: string | undefined): void {
  if (error === "screen-locked") emit("jarela:screen-locked");
  else if (error === "locked") emit("jarela:master-key-locked");
}

async function request<T>(path: string, init?: RequestOptions): Promise<T> {
  const mutation = !!init?.method && init.method !== "GET";
  if (mutation) startupReads.clear();
  else if (!init?.startup) startupReads.delete(path);
  const cfg = runtimeConfig();
  const maxAttempts = Math.max(1, cfg.httpMaxAttempts);
  const timeoutMs = init?.timeoutMs ?? cfg.httpRequestTimeoutMs;
  const { timeoutMs: _ignoreTimeoutMs, startup: _ignoreStartup, allowConflict: _ignoreAllowConflict, ...fetchInit } = init ?? {};
  const callerSignal = fetchInit.signal ?? null;

  let lastErr: unknown = null;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const timeoutCtrl = new AbortController();
    const timer = setTimeout(() => timeoutCtrl.abort(), timeoutMs);
    const onCallerAbort = () => timeoutCtrl.abort();
    callerSignal?.addEventListener("abort", onCallerAbort);

    try {
      const res = await fetch(`${BASE}${path}`, {
        headers: { "Content-Type": "application/json", ...fetchInit.headers },
        // The in-memory caches are the client cache layer; bypass the HTTP cache unless a caller opts in.
        cache: "no-store",
        ...fetchInit,
        signal: timeoutCtrl.signal,
      });
      if (!res.ok) {
        // 423 lock states mount the matching AppShell overlay; retrying cannot clear them.
        if (res.status === 423) {
          const body = (await res.clone().json().catch(() => null)) as { error?: string } | null;
          dispatchLockEvent(body?.error);
          throw new Error(`423 ${body?.error ?? "locked"}`);
        }
        if (res.status === 409 && init?.allowConflict) return parseJsonResponse<T>(res);
        const text = await res.text().catch(() => res.statusText);
        if (attempt < maxAttempts && isRetryable(null, res.status) && !callerSignal?.aborted) {
          lastErr = new Error(`${res.status} ${text}`);
          continue;
        }
        throw new Error(`${res.status} ${text}`);
      }
      return parseJsonResponse<T>(res);
    } catch (err) {
      // A caller cancel is never reported as a network failure.
      if (callerSignal?.aborted) throw err;
      lastErr = err;
      if (attempt < maxAttempts && isRetryable(err)) continue;
      throw err;
    } finally {
      if (mutation) startupReads.clear();
      clearTimeout(timer);
      callerSignal?.removeEventListener("abort", onCallerAbort);
    }
  }
  throw lastErr ?? new Error("request failed");
}

function send<T>(method: string, path: string, body?: unknown, init?: RequestOptions): Promise<T> {
  return request<T>(path, body === undefined ? { method, ...init } : { method, body: JSON.stringify(body), ...init });
}

const post = <T>(path: string, body?: unknown, init?: RequestOptions) => send<T>("POST", path, body, init);
const put = <T>(path: string, body?: unknown, init?: RequestOptions) => send<T>("PUT", path, body, init);
const patch = <T>(path: string, body?: unknown, init?: RequestOptions) => send<T>("PATCH", path, body, init);
const del = <T = Deleted>(path: string, body?: unknown) => send<T>("DELETE", path, body);

function query(params: Record<string, string | undefined>): string {
  const qs = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined) qs.set(key, value);
  }
  return qs.size ? `?${qs}` : "";
}

const finiteParam = (value?: number | null) =>
  typeof value === "number" && Number.isFinite(value) ? String(value) : undefined;

const enabledBody = (enabled: boolean, installMissing?: boolean) =>
  installMissing === undefined ? { enabled } : { enabled, install_missing: installMissing };

type OAuthStartInput = { client_id?: string; client_secret?: string; credential_id?: string };
const oauthStart = (provider: string) => (creds: OAuthStartInput) =>
  post<{ authorize_url: string; state: string; redirect_uri: string }>(`/integrations/${provider}/oauth/start`, creds);
const oauthStatus = (provider: string) => (state: string) =>
  request<{ status: "pending" | "done" | "error" | "unknown"; error?: string }>(
    `/integrations/${provider}/oauth/status?state=${enc(state)}`,
  );

type ScheduledTaskPatch = Partial<Pick<ScheduledTask, "agent_id" | "prompt" | "description" | "kind" | "schedule" | "enabled" | "silent">> & {
  reaction_kind?: "agent_prompt" | "script";
  reaction_script?: string | null;
  reaction_script_args?: Record<string, unknown> | null;
};
type WatcherReaction = {
  reaction_kind: "agent_prompt" | "script";
  reaction_prompt: string | null;
  reaction_script: string | null;
  reaction_script_args: Record<string, unknown> | null;
};
type WatcherCreate = Partial<WatcherReaction> & {
  agent_id: string;
  label: string;
  tool: string;
  args?: Record<string, unknown>;
  every_seconds: number;
  silent?: boolean;
};
type WatcherPatch = Partial<WatcherReaction & {
  agent_id: string;
  label: string;
  interval_seconds: number;
  enabled: boolean;
  silent: boolean;
}>;

type CompactResult = Partial<Omit<ThreadContextPin, "warm_summary_topics" | "warm_channel_summaries" | "pending_hot_since" | "pending_hot_since_seq">> & {
  compacted: boolean;
  summary?: string;
  reason?: string;
  message_count?: number;
  context_chars?: number;
  pruned?: number;
  archive_pruned?: number;
  warm_summary_topics?: string | null;
};

const agentPath = (id: string) => `/agents/${enc(id)}`;
const bridgePath = (id: string) => `/bridges/${enc(id)}`;
const recallPolicyPath = "/documents/recall-policy";
type RecallPolicyResponse = { policy: DocumentRecallPolicy; local_embeddings: boolean };

/** One runtime env setting row, as rendered by the settings panels. */
export interface EnvSettingEntry {
  name: string;
  type: "int" | "string" | "bool" | "enum";
  default: number | string | boolean;
  current: string;
  overridden: boolean;
  description: string;
  category: string;
  tier: "A" | "B" | "C";
  requiresRestart: boolean;
  agentWritable: boolean;
  enumValues?: readonly string[];
  min?: number;
  max?: number;
}

export interface EnvSettingPatch {
  name: string;
  value: string | null;
}

/** Surface the route's `{ error }` message instead of the raw status + JSON body. */
function normalizeEnvError(err: unknown): Error {
  const message = err instanceof Error ? err.message : String(err);
  const jsonStart = message.indexOf(" {");
  if (jsonStart >= 0) {
    try {
      const parsed = JSON.parse(message.slice(jsonStart + 1)) as { error?: unknown };
      if (typeof parsed.error === "string" && parsed.error) return new Error(parsed.error);
    } catch { /* not a JSON body */ }
  }
  return err instanceof Error ? err : new Error(message);
}

export const api = {
  workflows: {
    list: (agentId: string, limit = 50, after?: string) => {
      const params = new URLSearchParams({ agentId, limit: String(limit) });
      if (after) params.set("after", after);
      return request<WorkflowRun[]>(`/workflows?${params}`);
    },
    get: (agentId: string, id: string) => request<WorkflowRun>(`/workflows/${enc(id)}?${new URLSearchParams({ agentId })}`),
    create: (input: WorkflowCreate) => post<WorkflowRun>("/workflows", input),
    mutate: (id: string, input: WorkflowMutation, signal?: AbortSignal) =>
      post<WorkflowRun>(`/workflows/${enc(id)}`, input, { signal, timeoutMs: 120_000 }),
  },
  agents: {
    list: (opts?: { force?: boolean; cacheBust?: boolean }) => {
      const path = opts?.cacheBust ? `/agents?cacheBust=${Date.now()}` : "/agents";
      return cachedList(agentListCache, () => request<AgentConfig[]>(path), setAgentListCache, opts?.force === true);
    },
    recentReplies: () => {
      watchRecentAssistantReplies();
      return loadRecentAssistantReplies();
    },
    get: (id: string, opts?: { startup?: boolean }) => readMaybeStartup<AgentConfig>(agentPath(id), opts?.startup),
    create: async (data: AgentConfigIn) => {
      const created = await post<AgentConfig>("/agents", data);
      patchAgentList((rows) => [...rows, created]);
      return created;
    },
    update: async (id: string, data: Partial<AgentConfigIn>) => {
      const updated = await put<AgentConfig>(agentPath(id), data);
      patchAgentList((rows) => rows.map((a) => (a.id === id ? updated : a)));
      return updated;
    },
    duplicate: async (id: string, name?: string) => {
      const created = await post<AgentConfig>(`${agentPath(id)}/duplicate`, name ? { name } : {});
      patchAgentList((rows) => [...rows, created]);
      return created;
    },
    delete: async (id: string) => {
      const res = await del(agentPath(id));
      if (res.deleted) patchAgentList((rows) => rows.filter((a) => a.id !== id));
      return res;
    },
    getThread: (id: string, opts?: { startup?: boolean }) =>
      readMaybeStartup<ThreadSummary>(`${agentPath(id)}/thread`, opts?.startup),
    compact: (id: string, options?: { resetContext?: boolean }) =>
      post<CompactResult>(`${agentPath(id)}/compact`, { reset_context: options?.resetContext === true }, { timeoutMs: 180_000 }),
  },

  tools: {
    list: (opts?: { force?: boolean; query?: string; includeDisabled?: boolean }) => {
      const q = opts?.query?.trim();
      if (!q && opts?.includeDisabled) {
        return cachedList(
          toolListWithDisabledCache,
          () => request<ToolInfo[]>("/tools?include_disabled=true"),
          (rows) => writeListCache(toolListWithDisabledCache, rows),
          opts.force === true,
        );
      }
      const suffix = query({ q: q || undefined, include_disabled: opts?.includeDisabled ? "true" : undefined });
      if (suffix) return request<ToolInfo[]>(`/tools${suffix}`);
      return cachedList(toolListCache, () => request<ToolInfo[]>("/tools"), (rows) => writeListCache(toolListCache, rows), opts?.force === true);
    },
  },

  lifecycle: {
    adoption: {
      get: () => request<VersionAdoptionState>("/lifecycle/adoption"),
      action: (action: VersionAdoptionAction) => post<VersionAdoptionState>("/lifecycle/adoption", { action }),
      retryItem: (itemId: string) => post<VersionAdoptionState>("/lifecycle/adoption", { action: "retry", item_id: itemId }),
    },
  },

  builtinTools: {
    list: () => request<BuiltinToolCategoryInfo[]>("/builtin-tools"),
    setEnabled: (category: string, enabled: boolean) =>
      invalidatingTools(patch<{ category: string; enabled: boolean }>("/builtin-tools", { category, enabled })),
  },

  packages: {
    list: () => request<LangChainPackageListResponse>("/packages"),
    catalog: () => request<LangChainCatalogResponse>("/packages/catalog"),
    reload: () => invalidatingTools(post<LangChainPackageListResponse>("/packages/reload")),
    install: (spec: string, version?: string) =>
      post<LangChainPackageInstallResponse>("/packages/install", version ? { spec, version } : { spec }),
    remove: (spec: string) => del<{ status: "removed"; spec: string }>("/packages/install", { spec }),
    listPending: () => request<LangChainPackagePendingInstall[]>("/packages/install"),
    approveInstall: (id: string) => post<LangChainPackageInstallResponse>(`/packages/install/${enc(id)}`),
    denyInstall: (id: string) => del<{ status: "denied"; id: string }>(`/packages/install/${enc(id)}`),
    listManifests: () => request<LangChainPackageManifestRecord[]>("/packages/manifests"),
    getManifest: (name: string) => request<LangChainPackageManifestRecord>(`/packages/manifests/${enc(name)}`),
    createManifest: (data: LangChainPackageManifestInput) =>
      post<LangChainPackageManifestCreateResult>("/packages/manifests", data),
    updateManifest: (name: string, data: Omit<LangChainPackageManifestInput, "name">) =>
      put<LangChainPackageManifestCreateResult>(`/packages/manifests/${enc(name)}`, data),
    deleteManifest: (name: string) =>
      del<{ name: string; removed: boolean; load: LangChainPackageLoadResult }>(`/packages/manifests/${enc(name)}`),
    setManifestEnabled: (name: string, enabled: boolean, installMissing?: boolean) =>
      post<{ name: string; enabled: boolean; record: LangChainPackageManifestRecord; load: LangChainPackageLoadResult }>(
        `/packages/manifests/${enc(name)}/enabled`,
        enabledBody(enabled, installMissing),
      ),
    setDefaultEnabled: (id: string, enabled: boolean, installMissing?: boolean) =>
      post<{ id: string; enabled: boolean; package: DefaultLangChainPackageInfo }>(
        `/packages/defaults/${enc(id)}`,
        enabledBody(enabled, installMissing),
      ),
  },

  dependencies: {
    resolve: (target: string) => request<DependencyResolutionInfo>(`/dependencies?target=${enc(target)}`),
    optional: (category?: string) =>
      request<OptionalPackagesResponse>(category ? `/dependencies/optional?category=${enc(category)}` : "/dependencies/optional"),
    install: (target: string) => invalidatingTools(post<DependencyInstallOutcomeInfo>("/dependencies/install", { target })),
  },

  extensions: {
    list: () => request<ExtensionsListResponse>("/extensions"),
    getToolSecrets: (name: string) =>
      request<{ name: string; secrets: ToolSecretSlotInfo[] }>(`/extensions/tools/${enc(name)}/secrets`),
    saveToolSecrets: (name: string, values: Record<string, string>) =>
      put<{ name: string; secrets: ToolSecretSlotInfo[] }>(`/extensions/tools/${enc(name)}/secrets`, { values }),
    getToolConfig: (name: string) =>
      request<{ name: string; config: ToolConfigSlotInfo[] }>(`/extensions/tools/${enc(name)}/config`),
    saveToolConfig: (name: string, values: Record<string, string>) =>
      put<{ name: string; config: ToolConfigSlotInfo[] }>(`/extensions/tools/${enc(name)}/config`, { values }),
    setDropinEnabled: (name: string, enabled: boolean) =>
      invalidatingTools(patch<{ name: string; enabled: boolean }>(`/extensions/tools/${enc(name)}`, { enabled })),
  },

  browser: {
    status: () => request<BrowserExtensionStatus>("/extension/browser/status"),
    tabs: (opts?: { includeUnusable?: boolean; timeoutMs?: number }) => {
      const suffix = query({
        include_unusable: String(opts?.includeUnusable ?? true),
        timeout_ms: opts?.timeoutMs ? String(opts.timeoutMs) : undefined,
      });
      return request<BrowserTabsResponse>(`/extension/browser/tabs${suffix}`, { timeoutMs: opts?.timeoutMs ?? 12_000 });
    },
    activateTab: (tabId: number, opts?: { timeoutMs?: number }) =>
      post<BrowserActivateResponse>(
        "/extension/browser/activate",
        { tab_id: tabId, timeout_ms: opts?.timeoutMs },
        { timeoutMs: opts?.timeoutMs ?? 12_000 },
      ),
    history: (opts?: { limit?: number }) =>
      request<BrowserHistoryResponse>(`/extension/browser/history${query({ limit: opts?.limit ? String(opts.limit) : undefined })}`),
    retry: (cmdId: string, opts?: { timeoutMs?: number }) =>
      post<unknown>(
        "/extension/browser/retry",
        { cmd_id: cmdId, timeout_ms: opts?.timeoutMs },
        { timeoutMs: opts?.timeoutMs ?? 30_000 },
      ),
  },

  artifacts: {
    lifecycle: () => request<ArtifactLifecycleResponse>("/artifacts/lifecycle"),
    updateLifecycle: (changes: Partial<ArtifactLifecycleSettings>) =>
      patch<ArtifactLifecycleResponse>("/artifacts/lifecycle", changes),
    cleanup: (opts?: { dryRun?: boolean }) =>
      post<ArtifactCleanupResponse>("/artifacts/lifecycle", { dry_run: opts?.dryRun ?? false }),
  },

  threads: {
    list: (limit = 50, offset = 0) => request<ThreadSummary[]>(`/threads?limit=${limit}&offset=${offset}`),
    create: (agent_id: string, title?: string) => post<ThreadSummary>("/threads", { agent_id, title }),
    get: (thread_id: string, opts?: { limit?: number; before?: number; after?: number; startup?: boolean }) => {
      const suffix = query({
        limit: opts?.limit ? String(opts.limit) : undefined,
        before: opts?.before?.toString(),
        after: opts?.after?.toString(),
      });
      return readMaybeStartup<ThreadDetail>(`/threads/${thread_id}${suffix}`, opts?.startup);
    },
    metadata: (thread_id: string, signal?: AbortSignal) =>
      request<ThreadMetadata>(`/threads/${thread_id}?view=metadata`, { signal }),
    setMessageHiddenFromChat: (thread_id: string, message_id: string, hidden_from_chat: boolean) =>
      patch<{ updated: boolean }>(`/threads/${enc(thread_id)}/messages/${enc(message_id)}`, { hidden_from_chat }),
    delete: (thread_id: string) => del(`/threads/${thread_id}`),
    activity: (thread_id: string) => request<ThreadActivity>(`/threads/${thread_id}/activity`),
    abortRun: (thread_id: string) => del<{ aborted: boolean }>(`/threads/${thread_id}/run`),
    steerRun: async (thread_id: string, message: string, request_id: string) => {
      const result = await patch<{ steered: boolean; reason?: string }>(
        `/threads/${thread_id}/run`,
        { message, request_id },
        { allowConflict: true },
      );
      if (!result.steered && result.reason !== "no_active_run") {
        throw new Error(`Steering request rejected: ${result.reason ?? "unknown reason"}`);
      }
      return result;
    },
    setContextPin: (thread_id: string, hot_since_seq: number | null) =>
      patch<ThreadContextPin>(`/threads/${thread_id}/context-pin`, { hot_since_seq }),
  },

  memory: {
    getPolicy: () => request<{ policy: MemoryPolicy }>("/memory/policy"),
    setPolicy: (policy: MemoryPolicy) => patch<{ policy: MemoryPolicy }>("/memory/policy", { policy }),
    list: (namespace?: string, search?: string, limit = 50) =>
      request<MemoryItem[]>(`/memory${query({ namespace: namespace || undefined, search: search || undefined, limit: String(limit) })}`),
    search: (q: string, opts?: {
      source?: "all" | "memory" | "messages";
      limit?: number;
      min_similarity?: number;
      min_chat_similarity?: number;
    }) => {
      const suffix = query({
        q,
        source: opts?.source || undefined,
        limit: opts?.limit ? String(opts.limit) : undefined,
        min_similarity: opts?.min_similarity?.toString(),
        min_chat_similarity: opts?.min_chat_similarity?.toString(),
      });
      return request<{
        query: string;
        source: "all" | "memory" | "messages";
        hits: MemorySearchHit[];
        min_chat_similarity: number | null;
      }>(`/memory/search${suffix}`);
    },
    create: (namespace: string, key: string, value: unknown) => post<MemoryItem>("/memory", { namespace, key, value }),
    update: (namespace: string, key: string, value: unknown) =>
      put<MemoryItem>(`/memory/${enc(namespace)}/${enc(key)}`, { value }),
    delete: (namespace: string, key: string) => del(`/memory/${enc(namespace)}/${enc(key)}`),
  },

  models: {
    list: (opts?: { force?: boolean }) =>
      cachedList(modelListCache, () => request<ModelConfig[]>("/models"), setModelListCache, opts?.force === true),
    providers: () => request<string[]>("/providers"),
    catalog: (provider: string, overrides?: Record<string, unknown>) => {
      const path = `/providers/${enc(provider)}/models`;
      return overrides ? post<CatalogModel[]>(path, { params: overrides }) : request<CatalogModel[]>(path);
    },
    probe: (provider: string, model_id: string, params?: Record<string, unknown>, name?: string, credential_id?: string) =>
      post<{ ok: boolean; error?: string }>(
        `/providers/${enc(provider)}/probe`,
        { model_id, params, name, credential_id },
        { timeoutMs: 20_000 },
      ),
    compactThreads: (name: string, using: { provider: string; model_id: string; params?: Record<string, unknown> }) =>
      post<{ compacted: number; skipped: number; errors: Array<{ thread_id: string; error: string }> }>(
        `/models/${enc(name)}/compact-threads`,
        { using },
        { timeoutMs: 120_000 },
      ),
    create: async (name: string, data: ModelConfigIn) => {
      const created = await post<ModelConfig>("/models", { name, ...data });
      patchModelList((rows) => [...rows, created]);
      return created;
    },
    update: async (name: string, data: ModelConfigIn) => {
      const updated = await put<ModelConfig>(`/models/${enc(name)}`, data);
      patchModelList((rows) => rows.map((m) => (m.name === name ? updated : m)));
      return updated;
    },
    patch: async (name: string, data: ModelConfigPatch) => {
      const updated = await patch<ModelConfig>(`/models/${enc(name)}`, data);
      patchModelList();
      return updated;
    },
    delete: async (name: string) => {
      const res = await del(`/models/${enc(name)}`);
      if (res.deleted) {
        patchModelList((rows) => rows.filter((m) => m.name !== name));
        if (taskListCache.data) setTaskListCache(taskListCache.data.filter((t) => t.model_config_name !== name));
      }
      return res;
    },
  },

  voice: {
    models: (kind: "stt" | "tts") =>
      request<VoiceProviderCatalogResponse>(`/voice/models?kind=${kind}`),
  },

  images: {
    models: () => request<ImageCatalogResponse>("/images/models"),
  },

  credentials: {
    list: (filter?: { type?: string; provider?: string }) => {
      if (filter?.type === "integration" && !filter.provider) {
        return cachedList(
          integrationCredentialCache,
          () => request<Credential[]>("/credentials?type=integration"),
          (rows) => writeListCache(integrationCredentialCache, rows),
          false,
        );
      }
      return request<Credential[]>(`/credentials${query({ type: filter?.type || undefined, provider: filter?.provider || undefined })}`);
    },
    create: (data: CredentialIn, opts?: { force?: boolean }) =>
      thenRun(post<Credential>(`/credentials${opts?.force ? "?force=1" : ""}`, data), credentialsChanged),
    update: (id: string, data: Partial<CredentialIn>, opts?: { force?: boolean }) =>
      thenRun(put<Credential>(`/credentials/${enc(id)}${opts?.force ? "?force=1" : ""}`, data), credentialsChanged),
    delete: async (id: string) => {
      const res = await del(`/credentials/${enc(id)}`);
      if (res.deleted && typeof window !== "undefined") credentialsChanged();
      return res;
    },
  },

  profile: {
    get: (opts?: { startup?: boolean }) => readMaybeStartup<UserProfile>("/profile", opts?.startup),
    update: (data: Partial<Pick<UserProfile, "name" | "icon" | "about" | "preset">>) => put<UserProfile>("/profile", data),
    setLocationConsent: (consent: boolean) => put<UserProfile>("/profile/location", { consent }),
    updateLocation: (data: { lat: number; lng: number; accuracy_m?: number | null; label?: string | null }) =>
      post<UserProfile>("/profile/location", data),
    clearLocation: () => del<UserProfile>("/profile/location"),
  },

  push: {
    config: () => request<PushConfig>("/push"),
    subscribe: (input: PushSubscriptionCreate) => post<PushSubscriptionCreated>("/push/subscriptions", input),
    unsubscribe: (id: string) => del<PushSubscriptionDeleted>(`/push/subscriptions/${enc(id)}`),
  },

  access: {
    list: () => request<AccessWhitelistEntry[]>("/access"),
    add: (identity: string, display_name?: string | null) => post<AccessWhitelistEntry>("/access", { identity, display_name }),
    remove: (identity: string) => del(`/access/${enc(identity)}`),
  },

  tasks: {
    list: (opts?: { force?: boolean }) =>
      cachedList(taskListCache, () => request<TaskAssignment[]>("/tasks"), setTaskListCache, opts?.force === true),
    assign: async (agent_id: string, model_config_name: string, tool_policy?: ToolPolicy) => {
      const assigned = await put<TaskAssignment>(`/tasks/${enc(agent_id)}`, { model_config_name, tool_policy });
      patchTaskList((rows) => rows.some((t) => t.agent_id === agent_id)
        ? rows.map((t) => (t.agent_id === agent_id ? assigned : t))
        : [...rows, assigned]);
      return assigned;
    },
    unassign: async (agent_id: string) => {
      const res = await del(`/tasks/${enc(agent_id)}`);
      patchTaskList((rows) => rows.filter((t) => t.agent_id !== agent_id));
      return res;
    },
  },

  dashboard: {
    // Read-only aggregates: the server's 30s HTTP cache is intended here.
    metrics: (days = 30) => request<DashboardMetrics>(`/dashboard/metrics?days=${enc(String(days))}`, { cache: "default" }),
    pricingTask: () => request<DashboardPricingTaskStatus>("/dashboard/pricing-task"),
    setupPricingTask: () => post<DashboardPricingTaskStatus>("/dashboard/pricing-task", {}),
    refreshPricing: (opts?: { force?: boolean; ttlDays?: number }) => {
      const suffix = query({ force: opts?.force === true ? "1" : undefined, ttlDays: finiteParam(opts?.ttlDays) });
      return post<DashboardPricingRefreshResult>(`/dashboard/pricing${suffix}`, {});
    },
    currency: (opts?: { lat?: number | null; lng?: number | null; currency?: string | null; country?: string | null }) => {
      const suffix = query({
        lat: finiteParam(opts?.lat),
        lng: finiteParam(opts?.lng),
        currency: opts?.currency || undefined,
        country: opts?.country || undefined,
      });
      return request<DashboardCurrencyInfo>(`/dashboard/currency${suffix}`);
    },
  },

  mcp: {
    list: () => request<McpServer[]>("/mcp-servers"),
    create: (data: McpServerIn) => invalidatingTools(post<McpServer>("/mcp-servers", data)),
    update: (name: string, data: Partial<McpServerIn>) => invalidatingTools(put<McpServer>(`/mcp-servers/${enc(name)}`, data)),
    delete: (name: string) => invalidatingTools(del(`/mcp-servers/${enc(name)}`)),
    registry: (params?: { q?: string; cursor?: string; fresh?: boolean; curated?: boolean }) => {
      const suffix = query({
        q: params?.q || undefined,
        cursor: params?.cursor || undefined,
        fresh: params?.fresh ? "1" : undefined,
        curated: params?.curated === false ? "0" : undefined,
      });
      return request<{ entries: McpRegistryEntry[]; nextCursor?: string }>(`/mcp-servers/registry${suffix}`);
    },
    importManifest: (manifest: string) => post<{ entry: McpRegistryEntry }>("/mcp-servers/registry", { manifest }),
  },

  integrations: {
    list: () => cachedValue(integrationListCache, () => request<IntegrationsListResponse>("/integrations")),
    save: (name: string, values: Record<string, string>, authMethod?: "api_key" | "oauth") =>
      invalidatingIntegrations(
        put<IntegrationStatus>(`/integrations/${enc(name)}${authMethod ? `?auth_method=${authMethod}` : ""}`, values),
      ),
    delete: (name: string) => invalidatingIntegrations(del(`/integrations/${enc(name)}`)),
    test: (name: string, credentialId?: string) =>
      post<{ ok: boolean; error?: string; detail?: Record<string, unknown> }>(
        `/integrations/${enc(name)}/test`,
        credentialId ? { credentialId } : {},
      ),
    gmailOauthStart: oauthStart("gmail"),
    gmailOauthStatus: oauthStatus("gmail"),
    outlookOauthStart: oauthStart("outlook"),
    outlookOauthStatus: oauthStatus("outlook"),
    atlassianOauthStart: oauthStart("atlassian"),
    atlassianOauthStatus: oauthStatus("atlassian"),
  },

  env: {
    list: () => request<{ entries: EnvSettingEntry[] }>("/env"),
    save: (name: string, value: string | null) =>
      patch<{ ok: boolean; requiresRestart: boolean }>("/env", { name, value })
        .catch((err) => { throw normalizeEnvError(err); }),
    saveMany: (updates: readonly EnvSettingPatch[]) =>
      patch<{ ok: boolean; updates: EnvSettingPatch[] }>("/env", { updates })
        .catch((err) => { throw normalizeEnvError(err); }),
  },

  envSync: {
    preview: () => request<EnvSyncResult>("/env-sync"),
    apply: () => post<EnvSyncResult>("/env-sync", {}),
    allowlist: {
      get: () => request<EnvAllowlistConfig>("/env-sync/allowlist"),
      set: (integration: string, field: string, envVars: string[]) =>
        put<EnvAllowlistConfig>("/env-sync/allowlist", { integration, field, envVars }),
    },
  },

  pending: {
    list: (status?: "pending" | "approved" | "denied" | "failed") =>
      request<PendingAction[]>(`/pending-actions${status ? `?status=${status}` : ""}`),
    // `extras` carries user answers or approval-time secrets; secrets stay private.
    approve: (id: string, extras?: Record<string, unknown>) =>
      post<PendingAction>(`/pending-actions/${enc(id)}/approve`, extras ? { extras } : {}),
    deny: (id: string) => post<PendingAction>(`/pending-actions/${enc(id)}/deny`, {}),
  },

  codexDelegates: {
    get: (job_id: string) => request<CodexDelegateJobStatus>(`/delegations/codex/${enc(job_id)}`),
    cancel: (job_id: string) => del<CodexDelegateJobStatus>(`/delegations/codex/${enc(job_id)}`),
  },

  scheduledTasks: {
    list: (agent_id?: string) => request<ScheduledTask[]>(`/scheduled-tasks${agent_id ? `?agent_id=${enc(agent_id)}` : ""}`),
    update: (id: string, changes: ScheduledTaskPatch) => patch<ScheduledTask>(`/scheduled-tasks/${enc(id)}`, changes),
    cancel: (id: string) => del(`/scheduled-tasks/${enc(id)}`),
    runNow: (id: string) => post<{ accepted: boolean; task_id: string }>(`/scheduled-tasks/${enc(id)}/run`, {}),
  },

  watchers: {
    list: (agent_id?: string) => request<Watcher[]>(`/watchers${agent_id ? `?agent_id=${enc(agent_id)}` : ""}`),
    create: (data: WatcherCreate) => post<Watcher>("/watchers", data),
    update: (id: string, changes: WatcherPatch) => patch<Watcher>(`/watchers/${enc(id)}`, changes),
    cancel: (id: string) => del(`/watchers/${enc(id)}`),
    runNow: (id: string) => post<{ accepted: boolean; watcher_id: string }>(`/watchers/${enc(id)}/run`, {}),
    listReactionScripts: () => request<{ scripts: string[] }>("/watchers/reaction-scripts"),
  },

  documents: {
    listSources: () => request<DocumentSource[]>("/documents/sources"),
    createSource: (data: DocumentSourceIn) => post<DocumentSource>("/documents/sources", data),
    updateSource: (id: string, changes: DocumentSourcePatch) => patch<DocumentSource>(`/documents/sources/${enc(id)}`, changes),
    deleteSource: (id: string) => del(`/documents/sources/${enc(id)}`),
    reindex: (id: string) => post<DocumentReindexResult>(`/documents/sources/${enc(id)}/reindex`, {}),
    search: (q: string, opts?: { limit?: number; source_id?: string; min_similarity?: number; include_excluded?: boolean }) => {
      const suffix = query({
        q,
        limit: opts?.limit ? String(opts.limit) : undefined,
        source_id: opts?.source_id || undefined,
        min_similarity: opts?.min_similarity?.toString(),
        include_excluded: opts?.include_excluded ? "true" : undefined,
      });
      return request<DocumentSearchResponse>(`/documents/search${suffix}`);
    },
    getSettings: () => request<DocumentSettings>("/documents/settings"),
    getRecallPolicy: () => request<RecallPolicyResponse>(recallPolicyPath),
    setRecallPolicy: (policy: DocumentRecallPolicy) => put<RecallPolicyResponse>(recallPolicyPath, policy),
    setSettings: (changes: DocumentSettings) => put<DocumentSettings>("/documents/settings", changes),
    getIndexLifecycle: () => request<DocumentIndexLifecycleResponse>("/documents/lifecycle"),
    setIndexLifecycle: (changes: DocumentIndexLifecyclePatch) =>
      patch<DocumentIndexLifecycleResponse>("/documents/lifecycle", changes),
    runIndexMaintenance: (action: DocumentIndexMaintenanceAction) =>
      post<DocumentIndexMaintenanceAccepted>("/documents/lifecycle", action),
  },

  dreaming: {
    getOverview: () => request<DreamingOverview>("/dreaming"),
    update: (changes: DreamingPatch) => patch<DreamingOverview>("/dreaming", changes),
    run: (input: DreamTrigger) => post<DreamTriggerResponse>("/dreaming", input),
  },

  skills: {
    list: () => request<SkillListResponse>("/skills"),
    get: (id: string) => request<SkillWithContent>(`/skills/${enc(id)}`),
    create: (data: { id: string; content: string }) => post<{ id: string }>("/skills", data),
    update: (id: string, content: string) => put<{ id: string }>(`/skills/${enc(id)}`, { content }),
    delete: (id: string) => del(`/skills/${enc(id)}`),

    repos: {
      list: () => request<{ repos: SkillRepo[] }>("/skills/repos"),
      create: (data: SkillRepoIn) => post<SkillRepo>("/skills/repos", data),
      update: (id: string, changes: SkillRepoPatch) => patch<SkillRepo>(`/skills/repos/${enc(id)}`, changes),
      delete: (id: string) => del(`/skills/repos/${enc(id)}`),
    },
  },

  fs: {
    browse: (p?: string) =>
      request<{
        path: string;
        parent: string | null;
        home: string;
        entries: { name: string; path: string }[];
      }>(`/fs/browse${p ? `?path=${enc(p)}` : ""}`),
  },

  githubCopilotAuth: {
    status: () => request<{ signed_in: boolean; stored_at: string | null }>("/providers/github-copilot/auth"),
    start: () => post<{ device_code: string; user_code: string; verification_uri: string; expires_in: number; interval: number }>(
      "/providers/github-copilot/auth", {},
    ),
    poll: (device_code: string) =>
      put<{ status: string; access_token?: string; error?: string }>("/providers/github-copilot/auth", { device_code }),
    signOut: () => del("/providers/github-copilot/auth"),
  },

  bridges: {
    kinds: () => request<BridgeModuleInfo[]>("/bridges/kinds"),
    list: () => request<Bridge[]>("/bridges"),
    get: (id: string) => request<Bridge>(bridgePath(id)),
    create: (data: BridgeIn) => post<Bridge>("/bridges", data),
    update: (id: string, changes: BridgePatch) => patch<Bridge>(bridgePath(id), changes),
    delete: (id: string) => del(bridgePath(id)),
    status: (id: string) => request<BridgeLiveStatus>(`${bridgePath(id)}/status`),
    pair: (id: string) => post<{ accepted: boolean }>(`${bridgePath(id)}/pair`, {}),
    chats: (id: string) => request<BridgeChatsResponse>(`${bridgePath(id)}/chats`),
    lookup: (id: string, input: string) => post<{ chat: BridgeChat | null }>(`${bridgePath(id)}/lookup`, { input }),

    routes: {
      list: (bridge_id: string) => request<BridgeRoute[]>(`${bridgePath(bridge_id)}/routes`),
      create: (bridge_id: string, data: BridgeRouteIn) => post<BridgeRoute>(`${bridgePath(bridge_id)}/routes`, data),
      update: (bridge_id: string, route_id: string, changes: BridgeRoutePatch) =>
        patch<BridgeRoute>(`${bridgePath(bridge_id)}/routes/${enc(route_id)}`, changes),
      delete: (bridge_id: string, route_id: string) => del(`${bridgePath(bridge_id)}/routes/${enc(route_id)}`),
    },

    ignores: {
      list: (bridge_id: string) => request<BridgeIgnore[]>(`${bridgePath(bridge_id)}/ignores`),
      add: (bridge_id: string, data: BridgeIgnoreIn) => post<BridgeIgnore>(`${bridgePath(bridge_id)}/ignores`, data),
      remove: (bridge_id: string, remote_jid: string) => del(`${bridgePath(bridge_id)}/ignores/${enc(remote_jid)}`),
    },

    batches: {
      list: (bridge_id: string) => request<BridgeBatchesResponse>(`${bridgePath(bridge_id)}/batches`),
    },
  },

  tailscale: {
    status: () => request<TailscaleStatus>("/tailscale"),
  },

  harnesses: {
    list: () => cachedValue(harnessListCache, () => request<HarnessListResponse>("/harnesses")),
    get: (id: string) => request<Harness>(`/harnesses/${enc(id)}`),
    create: (data: HarnessIn) => invalidatingHarnesses(post<Harness>("/harnesses", data)),
    update: (id: string, changes: HarnessPatch) => invalidatingHarnesses(patch<Harness>(`/harnesses/${enc(id)}`, changes)),
    delete: (id: string) => invalidatingHarnesses(del(`/harnesses/${enc(id)}`)),
    setDefault: (id: string) => invalidatingHarnesses(put<{ id: string }>("/harnesses/default", { id })),
  },

  proxy: {
    get: () => request<ProxyConfigEnvelope>("/proxy-config"),
    save: (input: ProxyConfigInput) => put<ProxyConfigEnvelope>("/proxy-config", input),
    clear: () => del<ProxyConfigEnvelope & Deleted>("/proxy-config"),
  },

  allowedSites: {
    list: () => request<{ sites: AllowedSiteStatus[] }>("/allowed-sites"),
    add: (input: { hostname: string; ssrf_bypass?: boolean }) => post<{ site: AllowedSiteStatus }>("/allowed-sites", input),
    remove: (hostname: string) => del(`/allowed-sites/${enc(hostname)}`),
    setSsrfBypass: (hostname: string, ssrf_bypass: boolean) =>
      patch<{ ok: boolean }>(`/allowed-sites/${enc(hostname)}`, { ssrf_bypass }),
  },

  system: {
    abort: (reason?: string) => post<SystemAbortResponse>("/system/abort", { reason }),
    restart: (reason?: string) => post<SystemRestartResponse>("/system/restart", { reason }),
  },
};

// Agent run streaming (ADR-0008): one POST submits a turn, one EventSource subscribes to it.

export interface SubmitResult {
  accepted: boolean;
  code?: "run_in_flight" | string;
  error?: string;
}

export async function submitRun(
  thread_id: string,
  message: string,
  signal: AbortSignal,
  stream_options?: StreamOptions,
  attachments?: ContentPart[],
  channels?: string[],
  hot_since_seq?: number | null,
  message_metadata?: Record<string, unknown>,
): Promise<SubmitResult> {
  startupReads.clear();
  const payload: RunPayload = { message, stream_options, attachments };
  if (channels !== undefined) payload.channels = channels;
  if (hot_since_seq !== undefined) payload.hot_since_seq = hot_since_seq;
  if (message_metadata !== undefined) payload.message_metadata = message_metadata;
  const runPayload = await externalizeRunAttachmentsIfNeeded(payload, signal);

  const res = await fetch(`${BASE}/threads/${thread_id}/run`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(runPayload),
    signal,
  }).finally(() => startupReads.clear());
  if (res.status === 202) return { accepted: true };
  const body = await errorBody(res);
  if (res.status === 409) return { accepted: false, code: body.code ?? "run_in_flight" };
  throw new Error(`${res.status} ${body.error ?? res.statusText}`);
}

export function subscribeRun(
  thread_id: string,
  signal: AbortSignal,
  stream_options?: StreamOptions,
  await_continuation = false,
): AsyncGenerator<string> {
  const suffix = query({
    show_tools: stream_options?.filters?.include_tools === false ? "false" : undefined,
    show_thinking: stream_options?.filters?.include_thinking === false ? "false" : undefined,
    await_continuation: await_continuation ? "true" : undefined,
  });
  const url = `${BASE}/threads/${thread_id}/run${suffix}`;

  return (async function* () {
    const queue: string[] = [];
    const waiters: Array<() => void> = [];
    let done = false;
    let streamError: Error | null = null;
    let everOpened = false;
    let connectTimer: ReturnType<typeof setTimeout> | null = null;
    const notify = () => { while (waiters.length > 0) waiters.shift()?.(); };
    const clearConnectTimer = () => {
      if (connectTimer !== null) clearTimeout(connectTimer);
      connectTimer = null;
    };

    const es = new EventSource(url, { withCredentials: true });
    es.onmessage = (e) => {
      reportServerActivity();
      if (typeof e.data === "string") {
        queue.push(e.data);
        try {
          const parsed = JSON.parse(e.data) as { type?: string };
          if (parsed.type === "done" || parsed.type === "error") done = true;
        } catch { /* let consumer surface parse errors */ }
        notify();
      }
    };
    es.onopen = () => {
      reportServerActivity();
      everOpened = true;
      clearConnectTimer();
    };
    // CLOSED is terminal; only a failed first connect is an error, later drops reconnect.
    es.onerror = () => {
      if (es.readyState === EventSource.CLOSED) {
        done = true;
        notify();
        return;
      }
      if (!everOpened) {
        streamError = new Error("EventSource failed to open");
        done = true;
        notify();
      }
    };

    // EventSource retries CONNECTING forever; the timeout message is shown to the user.
    const connectTimeoutMs = runtimeConfig().sseConnectTimeoutMs;
    connectTimer = setTimeout(() => {
      connectTimer = null;
      if (!everOpened && !done) {
        streamError = new Error(
          `Connection timed out — the server didn't respond within ${Math.round(connectTimeoutMs / 1000)}s.`,
        );
        done = true;
        try { es.close(); } catch { /* */ }
        notify();
      }
    }, connectTimeoutMs);

    const onAbort = () => {
      done = true;
      clearConnectTimer();
      try { es.close(); } catch { /* */ }
      notify();
    };
    signal.addEventListener("abort", onAbort, { once: true });

    try {
      while (!done || queue.length > 0) {
        if (queue.length > 0) {
          yield queue.shift() as string;
          continue;
        }
        if (streamError) throw streamError;
        await new Promise<void>((resolve) => waiters.push(resolve));
      }
      if (streamError) throw streamError;
    } finally {
      clearConnectTimer();
      signal.removeEventListener("abort", onAbort);
      try { es.close(); } catch { /* */ }
    }
  })();
}
