import type { DocumentRecallPolicy } from "@/lib/documents/recall-policy";
import type {
  WorkflowRun,
  WorkflowCreate,
  WorkflowMutation,
  AgentConfig,
  AgentConfigIn,
  AgentInfo,
  Bridge,
  BridgeChatsResponse,
  BridgeIn,
  BridgeLiveStatus,
  BridgeModuleInfo,
  BridgePatch,
  BridgeRoute,
  BridgeRouteIn,
  BridgeRoutePatch,
  DashboardCurrencyInfo,
  DashboardMetrics,
  DashboardPricingRefreshResult,
  DashboardPricingTaskStatus,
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
  PendingAction,
  ScheduledTask,
  Watcher,
  DocumentSource,
  DocumentSourceIn,
  DocumentSourcePatch,
  DocumentSettings,
  DocumentHit,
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
  Skill,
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

function estimateJsonBytes(value: unknown): number {
  return textEncoder.encode(JSON.stringify(value)).byteLength;
}

function isInlineImagePart(part: ContentPart): part is Extract<ContentPart, { type: "image" }> {
  return part.type === "image";
}

async function uploadImageAttachment(
  part: Extract<ContentPart, { type: "image" }>,
  signal: AbortSignal,
): Promise<Extract<ContentPart, { type: "image_ref" }>> {
  const res = await fetch(`${BASE}/attachments/images`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ media_type: part.media_type, data: part.data }),
    signal,
  });
  if (!res.ok) {
    let body: { error?: string } = {};
    try { body = (await res.json()) as { error?: string }; } catch { /* ignore */ }
    throw new Error(`${res.status} ${body.error ?? res.statusText}`);
  }
  return res.json() as Promise<Extract<ContentPart, { type: "image_ref" }>>;
}

export async function uploadImageFile(
  file: File,
  signal?: AbortSignal,
): Promise<Extract<ContentPart, { type: "image_ref" }>> {
  return uploadAttachmentFile(file, "/attachments/images", signal) as Promise<Extract<ContentPart, { type: "image_ref" }>>;
}

export async function uploadBinaryFile(
  file: File,
  signal?: AbortSignal,
): Promise<Extract<ContentPart, { type: "file_ref" }>> {
  return uploadAttachmentFile(file, "/attachments/files", signal) as Promise<Extract<ContentPart, { type: "file_ref" }>>;
}

async function uploadAttachmentFile(
  file: File,
  path: "/attachments/images" | "/attachments/files",
  signal?: AbortSignal,
): Promise<Extract<ContentPart, { type: "image_ref" | "file_ref" }>> {
  const form = new FormData();
  form.append("file", file, file.name);
  const res = await fetch(`${BASE}${path}`, {
    method: "POST",
    body: form,
    signal,
  });
  if (!res.ok) {
    let body: { error?: string } = {};
    try { body = (await res.json()) as { error?: string }; } catch { /* ignore */ }
    throw new Error(`${res.status} ${body.error ?? res.statusText}`);
  }
  return res.json() as Promise<Extract<ContentPart, { type: "image_ref" | "file_ref" }>>;
}

async function externalizeRunAttachmentsIfNeeded(
  payload: {
    message: string;
    stream_options?: StreamOptions;
    attachments?: ContentPart[];
    hot_since_seq?: number | null;
  },
  signal: AbortSignal,
): Promise<typeof payload> {
  const attachments = payload.attachments;
  if (!attachments?.some(isInlineImagePart)) return payload;
  if (estimateJsonBytes(payload) < RUN_BODY_PREFLIGHT_LIMIT_BYTES) return payload;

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
    request<Array<{ agent_id: string; content: string }>>("/agents/recent-replies", { cache: "no-store" }),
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
  if (notify && typeof window !== "undefined") {
    window.dispatchEvent(new CustomEvent(event));
  }
  return cloneRows(snap);
}

function setAgentListCache(rows: AgentConfig[], notify = true): AgentConfig[] {
  return setNotifyingListCache(agentListCache, rows, "jarela:agents-changed", notify);
}

function setModelListCache(rows: ModelConfig[], notify = true): ModelConfig[] {
  return setNotifyingListCache(modelListCache, rows, "jarela:models-changed", notify);
}

function invalidateModelListCache(): void {
  invalidateCache(modelListCache);
}

function setTaskListCache(rows: TaskAssignment[], notify = true): TaskAssignment[] {
  return setNotifyingListCache(taskListCache, rows, "jarela:tasks-changed", notify);
}

// Tool list cache. Unlike agents/models/tasks, tool mutations don't patch the
// list in-place — they invalidate the cache and dispatch jarela:tools-changed
// so subscribers (useTools) force-refresh. The 30 s TTL matches the HTTP
// max-age so back/forward navigation never causes a redundant network round-trip.
function setToolListCache(rows: ToolInfo[]): ToolInfo[] {
  return writeListCache(toolListCache, rows);
}

function setToolListWithDisabledCache(rows: ToolInfo[]): ToolInfo[] {
  return writeListCache(toolListWithDisabledCache, rows);
}

function invalidateToolListCache(): void {
  invalidateCache(toolListCache);
  invalidateCache(toolListWithDisabledCache);
  if (typeof window !== "undefined") {
    window.dispatchEvent(new CustomEvent("jarela:tools-changed"));
  }
}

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
      // Critical: clear failed inflight requests. If we keep a rejected
      // promise here, every subsequent caller gets the same stale rejection
      // forever (until hard refresh), which is exactly what happens after a
      // temporary 423 lock during idle-screen unlock flows.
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

// Retry classifier matching the JARELA_HTTP_MAX_ATTEMPTS schema description:
// network errors, 5xx, and 429. 4xx (client errors) and 408 are not retried —
// the request is well-formed but the server says no, retrying won't change
// that. AbortError is also not retried (the caller cancelled deliberately).
function isRetryable(err: unknown, status?: number): boolean {
  if (status !== undefined) return status >= 500 || status === 429;
  if (err instanceof DOMException && err.name === "AbortError") return false;
  return true; // network errors / fetch rejections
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
  // Bound retained startup data when agents are switched rapidly.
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

async function request<T>(path: string, init?: RequestInit & { timeoutMs?: number; startup?: boolean; allowConflict?: boolean }): Promise<T> {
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
    // Per-attempt timeout. Respect a caller-supplied AbortSignal too —
    // if the caller cancels, we abort whichever attempt is in flight and
    // bail out of the retry loop immediately.
    const timeoutCtrl = new AbortController();
    const timer = setTimeout(() => timeoutCtrl.abort(), timeoutMs);
    const onCallerAbort = () => timeoutCtrl.abort();
    callerSignal?.addEventListener("abort", onCallerAbort);

    try {
      const res = await fetch(`${BASE}${path}`, {
        headers: { "Content-Type": "application/json", ...fetchInit.headers },
        // The in-memory list/value caches above are the client cache layer
        // and are invalidated on writes. The browser HTTP cache would honor
        // the server's short max-age and serve a stale list right after a
        // save, so bypass it unless a caller opts in.
        cache: "no-store",
        ...fetchInit,
        signal: timeoutCtrl.signal,
      });
      if (!res.ok) {
        // 423 lock states: distinct events so AppShell can mount the
        // right overlay (decrypt vs presence-check). Both throw so the
        // caller still sees the failure — no point retrying, the lock
        // isn't going to clear on its own.
        if (res.status === 423) {
          const cloned = res.clone();
          const body = (await cloned.json().catch(() => null)) as
            | { error?: string }
            | null;
          if (typeof window !== "undefined") {
            if (body?.error === "screen-locked") {
              window.dispatchEvent(new CustomEvent("jarela:screen-locked"));
            } else if (body?.error === "locked") {
              window.dispatchEvent(new CustomEvent("jarela:master-key-locked"));
            }
          }
          throw new Error(`423 ${body?.error ?? "locked"}`);
        }
        if (res.status === 409 && init?.allowConflict) return parseJsonResponse<T>(res);
        const text = await res.text().catch(() => res.statusText);
        // Retryable status codes: try again unless we've burned the budget
        // or the caller aborted.
        if (attempt < maxAttempts && isRetryable(null, res.status) && !callerSignal?.aborted) {
          lastErr = new Error(`${res.status} ${text}`);
          continue;
        }
        throw new Error(`${res.status} ${text}`);
      }
      return parseJsonResponse<T>(res);
    } catch (err) {
      // Bail out immediately on caller cancel — never report it as a
      // network failure.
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
  // Unreachable: the loop either returns or throws on every attempt.
  throw lastErr ?? new Error("request failed");
}

export const api = {
  workflows: {
    list: (agentId: string, limit = 50, after?: string) => {
      const query = new URLSearchParams({ agentId, limit: String(limit) });
      if (after) query.set("after", after);
      return request<WorkflowRun[]>(`/workflows?${query}`, { cache: "no-store" });
    },
    get: (agentId: string, id: string) => request<WorkflowRun>(
      `/workflows/${encodeURIComponent(id)}?${new URLSearchParams({ agentId })}`, { cache: "no-store" }),
    create: (input: WorkflowCreate) => request<WorkflowRun>("/workflows", { method: "POST", body: JSON.stringify(input) }),
    mutate: (id: string, input: WorkflowMutation, signal?: AbortSignal) => request<WorkflowRun>(
      `/workflows/${encodeURIComponent(id)}`, { method: "POST", body: JSON.stringify(input), signal, timeoutMs: 120_000 }),
  },
  agents: {
    list: (opts?: { force?: boolean; cacheBust?: boolean }) => {
      // A cache-busted path also misses a stale service-worker entry left by
      // an older build after an installation update.
      const path = opts?.cacheBust ? `/agents?cacheBust=${Date.now()}` : "/agents";
      return cachedList(agentListCache, () => request<AgentConfig[]>(path), setAgentListCache, opts?.force === true);
    },
    recentReplies: () => {
      watchRecentAssistantReplies();
      return loadRecentAssistantReplies();
    },
    get: (id: string, opts?: { startup?: boolean }) => {
      const path = `/agents/${encodeURIComponent(id)}`;
      return opts?.startup ? startupRead<AgentConfig>(path) : request<AgentConfig>(path);
    },
    create: async (data: AgentConfigIn) => {
      const created = await request<AgentConfig>("/agents", { method: "POST", body: JSON.stringify(data) });
      if (agentListCache.data) setAgentListCache([...agentListCache.data, created]);
      if (typeof window !== "undefined") window.dispatchEvent(new CustomEvent("jarela:agents-changed"));
      return created;
    },
    update: async (id: string, data: Partial<AgentConfigIn>) => {
      const updated = await request<AgentConfig>(`/agents/${encodeURIComponent(id)}`, { method: "PUT", body: JSON.stringify(data) });
      if (agentListCache.data) setAgentListCache(agentListCache.data.map((a) => (a.id === id ? updated : a)));
      if (typeof window !== "undefined") window.dispatchEvent(new CustomEvent("jarela:agents-changed"));
      return updated;
    },
    duplicate: async (id: string, name?: string) => {
      const created = await request<AgentConfig>(`/agents/${encodeURIComponent(id)}/duplicate`, {
        method: "POST",
        body: JSON.stringify(name ? { name } : {}),
      });
      if (agentListCache.data) setAgentListCache([...agentListCache.data, created]);
      if (typeof window !== "undefined") window.dispatchEvent(new CustomEvent("jarela:agents-changed"));
      return created;
    },
    delete: async (id: string) => {
      const res = await request<{ deleted: boolean }>(`/agents/${encodeURIComponent(id)}`, { method: "DELETE" });
      if (res.deleted) {
        if (agentListCache.data) setAgentListCache(agentListCache.data.filter((a) => a.id !== id));
        if (typeof window !== "undefined") window.dispatchEvent(new CustomEvent("jarela:agents-changed"));
      }
      return res;
    },
    getThread: (id: string, opts?: { startup?: boolean }) => {
      const path = `/agents/${encodeURIComponent(id)}/thread`;
      return opts?.startup ? startupRead<ThreadSummary>(path) : request<ThreadSummary>(path);
    },
    compact: (id: string, options?: { resetContext?: boolean }) =>
      request<{
        compacted: boolean;
        summary?: string;
        reason?: string;
        message_count?: number;
        context_chars?: number;
        pruned?: number;
        archive_pruned?: number;
        hot_since?: string | null;
        hot_since_seq?: number | null;
        warm_summary?: string | null;
        warm_summary_before?: string | null;
        warm_summary_before_seq?: number | null;
        warm_summary_computed_at?: string | null;
        warm_summary_source_messages?: number | null;
        warm_summary_source_chars?: number | null;
        warm_summary_topics?: string | null;
      }>(
        `/agents/${encodeURIComponent(id)}/compact`,
        // Conversation summarization can take longer than normal API calls,
        // so avoid tripping the default HTTP timeout for large threads.
        { method: "POST", body: JSON.stringify({ reset_context: options?.resetContext === true }), timeoutMs: 180_000 },
      ),
  },

  tools: {
    list: (opts?: { force?: boolean; query?: string; includeDisabled?: boolean }) => {
      const q = opts?.query?.trim();
      if (!q && opts?.includeDisabled) {
        return cachedList(
          toolListWithDisabledCache,
          () => request<ToolInfo[]>("/tools?include_disabled=true"),
          setToolListWithDisabledCache,
          opts.force === true,
        );
      }
      const params = new URLSearchParams();
      if (q) params.set("q", q);
      if (opts?.includeDisabled) params.set("include_disabled", "true");
      if (params.size > 0) return request<ToolInfo[]>(`/tools?${params.toString()}`);
      return cachedList(toolListCache, () => request<ToolInfo[]>("/tools"), setToolListCache, opts?.force === true);
    },
  },

  lifecycle: {
    adoption: {
      get: () => request<VersionAdoptionState>("/lifecycle/adoption", { cache: "no-store" }),
      action: (action: VersionAdoptionAction) =>
        request<VersionAdoptionState>("/lifecycle/adoption", {
          method: "POST",
          body: JSON.stringify({ action }),
          cache: "no-store",
        }),
      retryItem: (itemId: string) =>
        request<VersionAdoptionState>("/lifecycle/adoption", {
          method: "POST",
          body: JSON.stringify({ action: "retry", item_id: itemId }),
          cache: "no-store",
        }),
    },
  },

  builtinTools: {
    list: () => request<BuiltinToolCategoryInfo[]>("/builtin-tools"),
    setEnabled: async (category: string, enabled: boolean): Promise<{ category: string; enabled: boolean }> => {
      const result = await request<{ category: string; enabled: boolean }>("/builtin-tools", {
        method: "PATCH",
        body: JSON.stringify({ category, enabled }),
      });
      invalidateToolListCache();
      return result;
    },
  },

  packages: {
    list: () => request<LangChainPackageListResponse>("/packages"),
    catalog: () => request<LangChainCatalogResponse>("/packages/catalog"),
    reload: async (): Promise<LangChainPackageListResponse> => {
      const result = await request<LangChainPackageListResponse>("/packages/reload", { method: "POST" });
      invalidateToolListCache();
      return result;
    },
    install: (spec: string, version?: string) =>
      request<LangChainPackageInstallResponse>("/packages/install", {
        method: "POST",
        body: JSON.stringify(version ? { spec, version } : { spec }),
      }),
    remove: (spec: string) =>
      request<{ status: "removed"; spec: string }>("/packages/install", {
        method: "DELETE",
        body: JSON.stringify({ spec }),
      }),
    listPending: () =>
      request<LangChainPackagePendingInstall[]>("/packages/install"),
    approveInstall: (id: string) =>
      request<LangChainPackageInstallResponse>(
        `/packages/install/${encodeURIComponent(id)}`,
        { method: "POST" },
      ),
    denyInstall: (id: string) =>
      request<{ status: "denied"; id: string }>(
        `/packages/install/${encodeURIComponent(id)}`,
        { method: "DELETE" },
      ),
    listManifests: () =>
      request<LangChainPackageManifestRecord[]>("/packages/manifests"),
    getManifest: (name: string) =>
      request<LangChainPackageManifestRecord>(
        `/packages/manifests/${encodeURIComponent(name)}`,
      ),
    createManifest: (data: LangChainPackageManifestInput) =>
      request<LangChainPackageManifestCreateResult>("/packages/manifests", {
        method: "POST",
        body: JSON.stringify(data),
      }),
    updateManifest: (
      name: string,
      data: Omit<LangChainPackageManifestInput, "name">,
    ) =>
      request<LangChainPackageManifestCreateResult>(
        `/packages/manifests/${encodeURIComponent(name)}`,
        { method: "PUT", body: JSON.stringify(data) },
      ),
    deleteManifest: (name: string) =>
      request<{
        name: string;
        removed: boolean;
        load: import("./types").LangChainPackageLoadResult;
      }>(
        `/packages/manifests/${encodeURIComponent(name)}`,
        { method: "DELETE" },
      ),
    setManifestEnabled: (name: string, enabled: boolean, installMissing?: boolean) =>
      request<{
        name: string;
        enabled: boolean;
        record: LangChainPackageManifestRecord;
        load: import("./types").LangChainPackageLoadResult;
      }>(`/packages/manifests/${encodeURIComponent(name)}/enabled`, {
        method: "POST",
        body: JSON.stringify(installMissing === undefined ? { enabled } : { enabled, install_missing: installMissing }),
      }),
    setDefaultEnabled: (id: string, enabled: boolean, installMissing?: boolean) =>
      request<{
        id: string;
        enabled: boolean;
        package: import("./types").DefaultLangChainPackageInfo;
      }>(`/packages/defaults/${encodeURIComponent(id)}`, {
        method: "POST",
        body: JSON.stringify(installMissing === undefined ? { enabled } : { enabled, install_missing: installMissing }),
      }),
  },

  /**
   * Optional dependency state for a target (ADR-0121). `resolve` is read-only;
   * `install` runs only allowlisted installers unless the publisher is already
   * approved, and reports the plan it observed.
   */
  dependencies: {
    resolve: (target: string) =>
      request<import("./types").DependencyResolutionInfo>(
        `/dependencies?target=${encodeURIComponent(target)}`,
      ),
    optional: (category?: string) =>
      request<import("./types").OptionalPackagesResponse>(
        category ? `/dependencies/optional?category=${encodeURIComponent(category)}` : "/dependencies/optional",
      ),
    install: async (target: string): Promise<import("./types").DependencyInstallOutcomeInfo> => {
      const result = await request<import("./types").DependencyInstallOutcomeInfo>(
        "/dependencies/install",
        { method: "POST", body: JSON.stringify({ target }) },
      );
      invalidateToolListCache();
      return result;
    },
  },

  extensions: {
    list: () => request<ExtensionsListResponse>("/extensions"),
    getToolSecrets: (name: string) =>
      request<{ name: string; secrets: ToolSecretSlotInfo[] }>(
        `/extensions/tools/${encodeURIComponent(name)}/secrets`,
      ),
    saveToolSecrets: (name: string, values: Record<string, string>) =>
      request<{ name: string; secrets: ToolSecretSlotInfo[] }>(
        `/extensions/tools/${encodeURIComponent(name)}/secrets`,
        { method: "PUT", body: JSON.stringify({ values }) },
      ),
    getToolConfig: (name: string) =>
      request<{ name: string; config: ToolConfigSlotInfo[] }>(
        `/extensions/tools/${encodeURIComponent(name)}/config`,
      ),
    saveToolConfig: (name: string, values: Record<string, string>) =>
      request<{ name: string; config: ToolConfigSlotInfo[] }>(
        `/extensions/tools/${encodeURIComponent(name)}/config`,
        { method: "PUT", body: JSON.stringify({ values }) },
      ),
    setDropinEnabled: async (name: string, enabled: boolean): Promise<{ name: string; enabled: boolean }> => {
      const result = await request<{ name: string; enabled: boolean }>(
        `/extensions/tools/${encodeURIComponent(name)}`,
        { method: "PATCH", body: JSON.stringify({ enabled }) },
      );
      invalidateToolListCache();
      return result;
    },
  },

  browser: {
    status: () => request<BrowserExtensionStatus>("/extension/browser/status", { cache: "no-store" }),
    tabs: (opts?: { includeUnusable?: boolean; timeoutMs?: number }) => {
      const qs = new URLSearchParams();
      qs.set("include_unusable", String(opts?.includeUnusable ?? true));
      if (opts?.timeoutMs) qs.set("timeout_ms", String(opts.timeoutMs));
      return request<BrowserTabsResponse>(`/extension/browser/tabs?${qs.toString()}`, {
        cache: "no-store",
        timeoutMs: opts?.timeoutMs ?? 12_000,
      });
    },
    activateTab: (tabId: number, opts?: { timeoutMs?: number }) =>
      request<BrowserActivateResponse>("/extension/browser/activate", {
        method: "POST",
        body: JSON.stringify({ tab_id: tabId, timeout_ms: opts?.timeoutMs }),
        cache: "no-store",
        timeoutMs: opts?.timeoutMs ?? 12_000,
      }),
    history: (opts?: { limit?: number }) => {
      const qs = new URLSearchParams();
      if (opts?.limit) qs.set("limit", String(opts.limit));
      return request<BrowserHistoryResponse>(`/extension/browser/history${qs.size ? `?${qs.toString()}` : ""}`, { cache: "no-store" });
    },
    retry: (cmdId: string, opts?: { timeoutMs?: number }) =>
      request<unknown>("/extension/browser/retry", {
        method: "POST",
        body: JSON.stringify({ cmd_id: cmdId, timeout_ms: opts?.timeoutMs }),
        cache: "no-store",
        timeoutMs: opts?.timeoutMs ?? 30_000,
      }),
  },

  artifacts: {
    lifecycle: () => request<ArtifactLifecycleResponse>("/artifacts/lifecycle", { cache: "no-store" }),
    updateLifecycle: (patch: Partial<ArtifactLifecycleSettings>) =>
      request<ArtifactLifecycleResponse>("/artifacts/lifecycle", {
        method: "PATCH",
        body: JSON.stringify(patch),
        cache: "no-store",
      }),
    cleanup: (opts?: { dryRun?: boolean }) =>
      request<ArtifactCleanupResponse>("/artifacts/lifecycle", {
        method: "POST",
        body: JSON.stringify({ dry_run: opts?.dryRun ?? false }),
        cache: "no-store",
      }),
  },

  threads: {
    list: (limit = 50, offset = 0) => request<ThreadSummary[]>(`/threads?limit=${limit}&offset=${offset}`),
    create: (agent_id: string, title?: string) =>
      request<ThreadSummary>("/threads", { method: "POST", body: JSON.stringify({ agent_id, title }) }),
    get: (thread_id: string, opts?: { limit?: number; before?: number; after?: number; startup?: boolean }) => {
      const p = new URLSearchParams();
      if (opts?.limit) p.set("limit", String(opts.limit));
      if (opts?.before !== undefined) p.set("before", String(opts.before));
      // `after`: only return messages with a `seq` newer than this cursor.
      // Used by ChatView post-run to fetch the freshly-persisted
      // user+assistant pair instead of re-pulling the whole most-recent page.
      if (opts?.after !== undefined) p.set("after", String(opts.after));
      const qs = p.toString() ? `?${p}` : "";
      const path = `/threads/${thread_id}${qs}`;
      return opts?.startup ? startupRead<ThreadDetail>(path) : request<ThreadDetail>(path);
    },
    metadata: (thread_id: string, signal?: AbortSignal) =>
      request<ThreadMetadata>(`/threads/${thread_id}?view=metadata`, { signal }),
    setMessageHiddenFromChat: (thread_id: string, message_id: string, hidden_from_chat: boolean) =>
      request<{ updated: boolean }>(
        `/threads/${encodeURIComponent(thread_id)}/messages/${encodeURIComponent(message_id)}`,
        { method: "PATCH", body: JSON.stringify({ hidden_from_chat }) },
      ),
    delete: (thread_id: string) =>
      request<{ deleted: boolean }>(`/threads/${thread_id}`, { method: "DELETE" }),
    // What the thread is doing now (run phase, queued turns, compaction).
    activity: (thread_id: string) =>
      request<import("./types").ThreadActivity>(`/threads/${thread_id}/activity`, { cache: "no-store" }),
    // Abort the active agent run on this thread. The server's stream loop
    // catches the resulting AbortError and emits an `error` + `done` so
    // any UI queue-drain hook (e.g. ChatView) still fires.
    abortRun: (thread_id: string) =>
      request<{ aborted: boolean }>(`/threads/${thread_id}/run`, { method: "DELETE" }),
    // ADR-0080. Deliver a message typed mid-run to the agent that is already
    // streaming, instead of aborting it. Resolves `{ steered: false }` when no
    // run is active; a reused id with different content is an error.
    steerRun: async (thread_id: string, message: string, request_id: string) => {
      const result = await request<{ steered: boolean; reason?: string }>(`/threads/${thread_id}/run`, {
        method: "PATCH",
        body: JSON.stringify({ message, request_id }),
        allowConflict: true,
      });
      if (!result.steered && result.reason !== "no_active_run") {
        throw new Error(`Steering request rejected: ${result.reason ?? "unknown reason"}`);
      }
      return result;
    },
    // ADR-0042. Move the explicit hot/warm context boundary on this thread.
    // Pass `null` to clear the pin and let the agent's default window apply.
    // Fire-and-forget from the chat — UI updates optimistically and the
    // returned shape just confirms server-side state for resync if needed.
    setContextPin: (thread_id: string, hot_since_seq: number | null) =>
      request<import("./types").ThreadContextPin>(
        `/threads/${thread_id}/context-pin`,
        { method: "PATCH", body: JSON.stringify({ hot_since_seq }) },
      ),
  },

  memory: {
    getPolicy: () => request<{ policy: import("./types").MemoryPolicy }>("/memory/policy"),
    setPolicy: (policy: import("./types").MemoryPolicy) =>
      request<{ policy: import("./types").MemoryPolicy }>("/memory/policy", {
        method: "PATCH", body: JSON.stringify({ policy }),
      }),
    list: (namespace?: string, search?: string, limit = 50) => {
      const p = new URLSearchParams();
      if (namespace) p.set("namespace", namespace);
      if (search) p.set("search", search);
      p.set("limit", String(limit));
      return request<MemoryItem[]>(`/memory?${p}`);
    },
    search: (query: string, opts?: {
      source?: "all" | "memory" | "messages";
      limit?: number;
      min_similarity?: number;
      min_chat_similarity?: number;
    }) => {
      const p = new URLSearchParams({ q: query });
      if (opts?.source) p.set("source", opts.source);
      if (opts?.limit) p.set("limit", String(opts.limit));
      if (opts?.min_similarity !== undefined) p.set("min_similarity", String(opts.min_similarity));
      if (opts?.min_chat_similarity !== undefined) p.set("min_chat_similarity", String(opts.min_chat_similarity));
      return request<{
        query: string;
        source: "all" | "memory" | "messages";
        hits: MemorySearchHit[];
        min_chat_similarity: number | null;
      }>(`/memory/search?${p}`);
    },
    create: (namespace: string, key: string, value: unknown) =>
      request<MemoryItem>("/memory", { method: "POST", body: JSON.stringify({ namespace, key, value }) }),
    update: (namespace: string, key: string, value: unknown) =>
      request<MemoryItem>(`/memory/${encodeURIComponent(namespace)}/${encodeURIComponent(key)}`, {
        method: "PUT", body: JSON.stringify({ value }),
      }),
    delete: (namespace: string, key: string) =>
      request<{ deleted: boolean }>(`/memory/${encodeURIComponent(namespace)}/${encodeURIComponent(key)}`, { method: "DELETE" }),
  },

  models: {
    list: (opts?: { force?: boolean }) =>
      cachedList(modelListCache, () => request<ModelConfig[]>("/models"), setModelListCache, opts?.force === true),
    providers: () => request<string[]>("/providers"),
    catalog: (provider: string, overrides?: Record<string, unknown>) =>
      overrides
        ? request<import("./types").CatalogModel[]>(`/providers/${encodeURIComponent(provider)}/models`, {
            method: "POST",
            body: JSON.stringify({ params: overrides }),
          })
        : request<import("./types").CatalogModel[]>(`/providers/${encodeURIComponent(provider)}/models`),
    probe: (provider: string, model_id: string, params?: Record<string, unknown>, name?: string, credential_id?: string) =>
      request<{ ok: boolean; error?: string }>(`/providers/${encodeURIComponent(provider)}/probe`, {
        method: "POST",
        body: JSON.stringify({ model_id, params, name, credential_id }),
        timeoutMs: 20_000,
      }),
    compactThreads: (name: string, using: { provider: string; model_id: string; params?: Record<string, unknown> }) =>
      request<{ compacted: number; skipped: number; errors: Array<{ thread_id: string; error: string }> }>(
        `/models/${encodeURIComponent(name)}/compact-threads`,
        {
          method: "POST",
          body: JSON.stringify({ using }),
          timeoutMs: 120_000,
        },
      ),
    create: async (name: string, data: ModelConfigIn) => {
      const created = await request<ModelConfig>("/models", { method: "POST", body: JSON.stringify({ name, ...data }) });
      if (modelListCache.data) setModelListCache([...modelListCache.data, created]);
      else invalidateModelListCache();
      if (typeof window !== "undefined") window.dispatchEvent(new CustomEvent("jarela:models-changed"));
      return created;
    },
    update: async (name: string, data: ModelConfigIn) => {
      const updated = await request<ModelConfig>(`/models/${encodeURIComponent(name)}`, { method: "PUT", body: JSON.stringify(data) });
      if (modelListCache.data) setModelListCache(modelListCache.data.map((m) => (m.name === name ? updated : m)));
      else invalidateModelListCache();
      if (typeof window !== "undefined") window.dispatchEvent(new CustomEvent("jarela:models-changed"));
      return updated;
    },
    patch: async (name: string, data: ModelConfigPatch) => {
      const updated = await request<ModelConfig>(`/models/${encodeURIComponent(name)}`, { method: "PATCH", body: JSON.stringify(data) });
      // Enabling/disabling or setting the default can move the default flag
      // on other rows, so drop the cached list instead of patching one row.
      invalidateModelListCache();
      if (typeof window !== "undefined") window.dispatchEvent(new CustomEvent("jarela:models-changed"));
      return updated;
    },
    delete: async (name: string) => {
      const res = await request<{ deleted: boolean }>(`/models/${encodeURIComponent(name)}`, { method: "DELETE" });
      if (res.deleted) {
        if (modelListCache.data) setModelListCache(modelListCache.data.filter((m) => m.name !== name));
        else invalidateModelListCache();
        if (typeof window !== "undefined") window.dispatchEvent(new CustomEvent("jarela:models-changed"));
        // Deleting a model cascades to its assignments server-side; drop the
        // task list cache so the next read reflects the server.
        if (taskListCache.data) setTaskListCache(taskListCache.data.filter((t) => t.model_config_name !== name));
      }
      return res;
    },
  },

  credentials: {
    list: (filter?: { type?: string; provider?: string }) => {
      if (filter?.type === "integration" && !filter.provider) {
        return cachedList(
          integrationCredentialCache,
          () => request<Credential[]>("/credentials?type=integration"),
          (rows) => {
            return writeListCache(integrationCredentialCache, rows);
          },
          false,
        );
      }
      const qs = new URLSearchParams();
      if (filter?.type) qs.set("type", filter.type);
      if (filter?.provider) qs.set("provider", filter.provider);
      const suffix = qs.toString() ? `?${qs.toString()}` : "";
      return request<Credential[]>(`/credentials${suffix}`);
    },
    create: async (data: CredentialIn, opts?: { force?: boolean }) => {
      const qs = opts?.force ? "?force=1" : "";
      const created = await request<Credential>(`/credentials${qs}`, { method: "POST", body: JSON.stringify(data) });
      invalidateCache(integrationCredentialCache);
      if (typeof window !== "undefined") window.dispatchEvent(new CustomEvent("jarela:credentials-changed"));
      return created;
    },
    update: async (id: string, data: Partial<CredentialIn>, opts?: { force?: boolean }) => {
      const qs = opts?.force ? "?force=1" : "";
      const updated = await request<Credential>(`/credentials/${encodeURIComponent(id)}${qs}`, {
        method: "PUT", body: JSON.stringify(data),
      });
      invalidateCache(integrationCredentialCache);
      if (typeof window !== "undefined") window.dispatchEvent(new CustomEvent("jarela:credentials-changed"));
      return updated;
    },
    delete: async (id: string) => {
      const res = await request<{ deleted: boolean }>(`/credentials/${encodeURIComponent(id)}`, { method: "DELETE" });
      if (res.deleted && typeof window !== "undefined") {
        invalidateCache(integrationCredentialCache);
        window.dispatchEvent(new CustomEvent("jarela:credentials-changed"));
      }
      return res;
    },
  },

  profile: {
    get: (opts?: { startup?: boolean }) =>
      opts?.startup ? startupRead<UserProfile>("/profile") : request<UserProfile>("/profile"),
    update: (data: Partial<Pick<UserProfile, "name" | "icon" | "about" | "preset">>) =>
      request<UserProfile>("/profile", { method: "PUT", body: JSON.stringify(data) }),
    setLocationConsent: (consent: boolean) =>
      request<UserProfile>("/profile/location", { method: "PUT", body: JSON.stringify({ consent }) }),
    updateLocation: (data: { lat: number; lng: number; accuracy_m?: number | null; label?: string | null }) =>
      request<UserProfile>("/profile/location", { method: "POST", body: JSON.stringify(data) }),
    clearLocation: () =>
      request<UserProfile>("/profile/location", { method: "DELETE" }),
  },

  access: {
    list: () => request<import("./types").AccessWhitelistEntry[]>("/access"),
    add: (identity: string, display_name?: string | null) =>
      request<import("./types").AccessWhitelistEntry>("/access", {
        method: "POST", body: JSON.stringify({ identity, display_name }),
      }),
    remove: (identity: string) =>
      request<{ deleted: boolean }>(`/access/${encodeURIComponent(identity)}`, { method: "DELETE" }),
  },

  tasks: {
    list: (opts?: { force?: boolean }) =>
      cachedList(taskListCache, () => request<TaskAssignment[]>("/tasks"), setTaskListCache, opts?.force === true),
    assign: async (agent_id: string, model_config_name: string, tool_policy?: ToolPolicy) => {
      const assigned = await request<TaskAssignment>(`/tasks/${encodeURIComponent(agent_id)}`, {
        method: "PUT", body: JSON.stringify({ model_config_name, tool_policy }),
      });
      if (taskListCache.data) {
        const exists = taskListCache.data.some((t) => t.agent_id === agent_id);
        const next = exists
          ? taskListCache.data.map((t) => (t.agent_id === agent_id ? assigned : t))
          : [...taskListCache.data, assigned];
        setTaskListCache(next);
      } else if (typeof window !== "undefined") {
        window.dispatchEvent(new CustomEvent("jarela:tasks-changed"));
      }
      return assigned;
    },
    unassign: async (agent_id: string) => {
      const res = await request<{ deleted: boolean }>(`/tasks/${encodeURIComponent(agent_id)}`, { method: "DELETE" });
      if (taskListCache.data) setTaskListCache(taskListCache.data.filter((t) => t.agent_id !== agent_id));
      else if (typeof window !== "undefined") window.dispatchEvent(new CustomEvent("jarela:tasks-changed"));
      return res;
    },
  },

  dashboard: {
    // Read-only aggregates: the server's 30s HTTP cache is intended here.
    metrics: (days = 30) => request<DashboardMetrics>(`/dashboard/metrics?days=${encodeURIComponent(String(days))}`, { cache: "default" }),
    pricingTask: () => request<DashboardPricingTaskStatus>("/dashboard/pricing-task"),
    setupPricingTask: () => request<DashboardPricingTaskStatus>("/dashboard/pricing-task", {
      method: "POST",
      body: "{}",
    }),
    refreshPricing: (opts?: { force?: boolean; ttlDays?: number }) => {
      const qs = new URLSearchParams();
      if (opts?.force === true) qs.set("force", "1");
      if (typeof opts?.ttlDays === "number" && Number.isFinite(opts.ttlDays)) qs.set("ttlDays", String(opts.ttlDays));
      const suffix = qs.toString() ? `?${qs.toString()}` : "";
      return request<DashboardPricingRefreshResult>(`/dashboard/pricing${suffix}`, {
        method: "POST",
        body: "{}",
      });
    },
    currency: (opts?: { lat?: number | null; lng?: number | null; currency?: string | null; country?: string | null }) => {
      const qs = new URLSearchParams();
      if (typeof opts?.lat === "number" && Number.isFinite(opts.lat)) qs.set("lat", String(opts.lat));
      if (typeof opts?.lng === "number" && Number.isFinite(opts.lng)) qs.set("lng", String(opts.lng));
      if (opts?.currency) qs.set("currency", opts.currency);
      if (opts?.country) qs.set("country", opts.country);
      const suffix = qs.toString() ? `?${qs.toString()}` : "";
      return request<DashboardCurrencyInfo>(`/dashboard/currency${suffix}`);
    },
  },

  mcp: {
    list: () => request<McpServer[]>("/mcp-servers"),
    create: async (data: McpServerIn): Promise<McpServer> => {
      const result = await request<McpServer>("/mcp-servers", { method: "POST", body: JSON.stringify(data) });
      invalidateToolListCache();
      return result;
    },
    update: async (name: string, data: Partial<McpServerIn>): Promise<McpServer> => {
      const result = await request<McpServer>(`/mcp-servers/${encodeURIComponent(name)}`, { method: "PUT", body: JSON.stringify(data) });
      invalidateToolListCache();
      return result;
    },
    delete: async (name: string): Promise<{ deleted: boolean }> => {
      const result = await request<{ deleted: boolean }>(`/mcp-servers/${encodeURIComponent(name)}`, { method: "DELETE" });
      invalidateToolListCache();
      return result;
    },
    registry: (params?: {
      q?: string;
      cursor?: string;
      fresh?: boolean;
      curated?: boolean;
    }) => {
      const qs = new URLSearchParams();
      if (params?.q) qs.set("q", params.q);
      if (params?.cursor) qs.set("cursor", params.cursor);
      if (params?.fresh) qs.set("fresh", "1");
      if (params?.curated === false) qs.set("curated", "0");
      const suffix = qs.toString() ? `?${qs}` : "";
      return request<{ entries: McpRegistryEntry[]; nextCursor?: string }>(`/mcp-servers/registry${suffix}`);
    },
    importManifest: (manifest: string) =>
      request<{ entry: McpRegistryEntry }>("/mcp-servers/registry", {
        method: "POST",
        body: JSON.stringify({ manifest }),
      }),
  },

  integrations: {
    list: () => cachedValue(integrationListCache, () => request<IntegrationsListResponse>("/integrations")),
    /** `authMethod` selects the auth mode for integrations that declare `auth_modes` (ADR-0139). */
    save: async (name: string, values: Record<string, string>, authMethod?: "api_key" | "oauth") => {
      const query = authMethod ? `?auth_method=${authMethod}` : "";
      const result = await request<IntegrationStatus>(`/integrations/${encodeURIComponent(name)}${query}`, {
        method: "PUT", body: JSON.stringify(values),
      });
      invalidateCache(integrationListCache);
      return result;
    },
    delete: async (name: string) => {
      const result = await request<{ deleted: boolean }>(`/integrations/${encodeURIComponent(name)}`, { method: "DELETE" });
      invalidateCache(integrationListCache);
      return result;
    },
    test: (name: string, credentialId?: string) =>
      request<{ ok: boolean; error?: string; detail?: Record<string, unknown> }>(
        `/integrations/${encodeURIComponent(name)}/test`,
        { method: "POST", body: JSON.stringify(credentialId ? { credentialId } : {}) },
      ),
    gmailOauthStart: (creds: { client_id?: string; client_secret?: string; credential_id?: string }) =>
      request<{ authorize_url: string; state: string; redirect_uri: string }>(
        `/integrations/gmail/oauth/start`,
        { method: "POST", body: JSON.stringify(creds) },
      ),
    gmailOauthStatus: (state: string) =>
      request<{ status: "pending" | "done" | "error" | "unknown"; error?: string }>(
        `/integrations/gmail/oauth/status?state=${encodeURIComponent(state)}`,
      ),
    outlookOauthStart: (creds: { client_id?: string; client_secret?: string; credential_id?: string }) =>
      request<{ authorize_url: string; state: string; redirect_uri: string }>(
        `/integrations/outlook/oauth/start`,
        { method: "POST", body: JSON.stringify(creds) },
      ),
    outlookOauthStatus: (state: string) =>
      request<{ status: "pending" | "done" | "error" | "unknown"; error?: string }>(
        `/integrations/outlook/oauth/status?state=${encodeURIComponent(state)}`,
      ),
    atlassianOauthStart: (creds: { client_id?: string; client_secret?: string; credential_id?: string }) =>
      request<{ authorize_url: string; state: string; redirect_uri: string }>(
        `/integrations/atlassian/oauth/start`,
        { method: "POST", body: JSON.stringify(creds) },
      ),
    atlassianOauthStatus: (state: string) =>
      request<{ status: "pending" | "done" | "error" | "unknown"; error?: string }>(
        `/integrations/atlassian/oauth/status?state=${encodeURIComponent(state)}`,
      ),
  },

  envSync: {
    preview: () => request<EnvSyncResult>("/env-sync"),
    apply: () => request<EnvSyncResult>("/env-sync", { method: "POST", body: "{}" }),
    allowlist: {
      get: () => request<EnvAllowlistConfig>("/env-sync/allowlist"),
      set: (integration: string, field: string, envVars: string[]) =>
        request<EnvAllowlistConfig>("/env-sync/allowlist", {
          method: "PUT",
          body: JSON.stringify({ integration, field, envVars }),
        }),
    },
  },

  pending: {
    list: (status?: "pending" | "approved" | "denied" | "failed") =>
      request<PendingAction[]>(`/pending-actions${status ? `?status=${status}` : ""}`),
    // `extras` carries user-entered answers or approval-time secrets. Secrets
    // remain private; ask_choice answers are returned by check_proposal.
    approve: (id: string, extras?: Record<string, unknown>) =>
      request<PendingAction>(
        `/pending-actions/${encodeURIComponent(id)}/approve`,
        { method: "POST", body: JSON.stringify(extras ? { extras } : {}) },
      ),
    deny: (id: string) =>
      request<PendingAction>(`/pending-actions/${encodeURIComponent(id)}/deny`, { method: "POST", body: "{}" }),
  },

  codexDelegates: {
    get: (job_id: string) =>
      request<CodexDelegateJobStatus>(`/delegations/codex/${encodeURIComponent(job_id)}`),
    cancel: (job_id: string) =>
      request<CodexDelegateJobStatus>(`/delegations/codex/${encodeURIComponent(job_id)}`, { method: "DELETE" }),
  },

  scheduledTasks: {
    list: (agent_id?: string) =>
      request<ScheduledTask[]>(`/scheduled-tasks${agent_id ? `?agent_id=${encodeURIComponent(agent_id)}` : ""}`),
    // ADR-0032 — patch supports the reaction discriminator. Mirrors the
    // watchers.update shape; explicit reaction_kind triggers a full replace.
    update: (id: string, patch: Partial<Pick<ScheduledTask, "agent_id" | "prompt" | "description" | "kind" | "schedule" | "enabled" | "silent">> & {
      reaction_kind?: "agent_prompt" | "script";
      reaction_script?: string | null;
      reaction_script_args?: Record<string, unknown> | null;
    }) =>
      request<ScheduledTask>(`/scheduled-tasks/${encodeURIComponent(id)}`, { method: "PATCH", body: JSON.stringify(patch) }),
    cancel: (id: string) =>
      request<{ deleted: boolean }>(`/scheduled-tasks/${encodeURIComponent(id)}`, { method: "DELETE" }),
    runNow: (id: string) =>
      request<{ accepted: boolean; task_id: string }>(`/scheduled-tasks/${encodeURIComponent(id)}/run`, { method: "POST", body: "{}" }),
  },

  // Event-driven watchers (ADR-0027). Polls a built-in tool every N
  // seconds; only fires the agent when the tool output changes.
  watchers: {
    list: (agent_id?: string) =>
      request<Watcher[]>(`/watchers${agent_id ? `?agent_id=${encodeURIComponent(agent_id)}` : ""}`),
    create: (data: {
      agent_id: string;
      label: string;
      tool: string;
      args?: Record<string, unknown>;
      every_seconds: number;
      silent?: boolean;
      reaction_kind?: "agent_prompt" | "script";
      reaction_prompt?: string | null;
      reaction_script?: string | null;
      reaction_script_args?: Record<string, unknown> | null;
    }) =>
      request<Watcher>("/watchers", { method: "POST", body: JSON.stringify(data) }),
    update: (
      id: string,
      patch: Partial<{
        agent_id: string;
        label: string;
        interval_seconds: number;
        enabled: boolean;
        silent: boolean;
        reaction_kind: "agent_prompt" | "script";
        reaction_prompt: string | null;
        reaction_script: string | null;
        reaction_script_args: Record<string, unknown> | null;
      }>,
    ) =>
      request<Watcher>(`/watchers/${encodeURIComponent(id)}`, { method: "PATCH", body: JSON.stringify(patch) }),
    cancel: (id: string) =>
      request<{ deleted: boolean }>(`/watchers/${encodeURIComponent(id)}`, { method: "DELETE" }),
    runNow: (id: string) =>
      request<{ accepted: boolean; watcher_id: string }>(`/watchers/${encodeURIComponent(id)}/run`, { method: "POST", body: "{}" }),
    // ADR-0031: list registered reaction scripts (`reaction.*` namespace)
    // for the watcher UI's reaction-kind picker.
    listReactionScripts: () =>
      request<{ scripts: string[] }>("/watchers/reaction-scripts"),
  },

  // Document RAG (ADR-0024). Folder sources are scanned by the scheduler
  // every ~10 minutes; the search endpoint is a thin wrapper over the
  // `documents_search` tool so callers can preview hits without invoking
  // an agent.
  documents: {
    listSources: () => request<DocumentSource[]>("/documents/sources"),
    createSource: (data: DocumentSourceIn) =>
      request<DocumentSource>("/documents/sources", { method: "POST", body: JSON.stringify(data) }),
    updateSource: (id: string, patch: DocumentSourcePatch) =>
      request<DocumentSource>(`/documents/sources/${encodeURIComponent(id)}`, { method: "PATCH", body: JSON.stringify(patch) }),
    deleteSource: (id: string) =>
      request<{ deleted: boolean }>(`/documents/sources/${encodeURIComponent(id)}`, { method: "DELETE" }),
    reindex: (id: string) =>
      request<DocumentReindexResult>(`/documents/sources/${encodeURIComponent(id)}/reindex`, { method: "POST", body: "{}" }),
    search: (q: string, opts?: { limit?: number; source_id?: string; min_similarity?: number; include_excluded?: boolean }) => {
      const p = new URLSearchParams({ q });
      if (opts?.limit) p.set("limit", String(opts.limit));
      if (opts?.source_id) p.set("source_id", opts.source_id);
      if (opts?.min_similarity !== undefined) p.set("min_similarity", String(opts.min_similarity));
      if (opts?.include_excluded) p.set("include_excluded", "true");
      return request<DocumentSearchResponse>(`/documents/search?${p.toString()}`);
    },
    getSettings: () => request<DocumentSettings>("/documents/settings"),
    getRecallPolicy: () => request<{ policy: DocumentRecallPolicy; local_embeddings: boolean }>("/documents/recall-policy", { cache: "no-store" }),
    setRecallPolicy: (policy: DocumentRecallPolicy) =>
      request<{ policy: DocumentRecallPolicy; local_embeddings: boolean }>("/documents/recall-policy", {
        method: "PUT", body: JSON.stringify(policy),
      }),
    setSettings: (patch: DocumentSettings) =>
      request<DocumentSettings>("/documents/settings", { method: "PUT", body: JSON.stringify(patch) }),
    // ADR-0133 lifecycle controls. GET is polled while a maintenance action
    // runs, so it must bypass the HTTP cache; POST returns 202 while the
    // action continues on the server's writer worker.
    getIndexLifecycle: () =>
      request<DocumentIndexLifecycleResponse>("/documents/lifecycle", { cache: "no-store" }),
    setIndexLifecycle: (patch: DocumentIndexLifecyclePatch) =>
      request<DocumentIndexLifecycleResponse>("/documents/lifecycle", {
        method: "PATCH", body: JSON.stringify(patch),
      }),
    runIndexMaintenance: (action: DocumentIndexMaintenanceAction) =>
      request<DocumentIndexMaintenanceAccepted>("/documents/lifecycle", {
        method: "POST", body: JSON.stringify(action),
      }),
  },

  // Agent dreaming (ADR-0135). GET is polled while a dream runs; POST starts
  // one dream and returns 202. The journal is included in the overview so the
  // Knowledge panel does not need a second request.
  dreaming: {
    getOverview: () => request<DreamingOverview>("/dreaming", { cache: "no-store" }),
    update: (patch: DreamingPatch) =>
      request<DreamingOverview>("/dreaming", { method: "PATCH", body: JSON.stringify(patch) }),
    run: (input: DreamTrigger) =>
      request<DreamTriggerResponse>("/dreaming", { method: "POST", body: JSON.stringify(input) }),
  },

  // GETs pass `cache: "no-store"` — the server's short Cache-Control TTL
  // (lib/api/responses.ts#cachedJson) is meant for panels that re-render on
  // an interval, not for the write-then-reread cycle here: the Skills panel
  // saves/deletes and immediately reloads the list, and a browser HTTP-cache
  // hit within that TTL would show stale content right after a save.
  skills: {
    list: () => request<SkillListResponse>("/skills", { cache: "no-store" }),
    get: (id: string) => request<SkillWithContent>(`/skills/${encodeURIComponent(id)}`, { cache: "no-store" }),
    create: (data: { id: string; content: string }) =>
      request<{ id: string }>("/skills", { method: "POST", body: JSON.stringify(data) }),
    update: (id: string, content: string) =>
      request<{ id: string }>(`/skills/${encodeURIComponent(id)}`, {
        method: "PUT",
        body: JSON.stringify({ content }),
      }),
    delete: (id: string) =>
      request<{ deleted: boolean }>(`/skills/${encodeURIComponent(id)}`, { method: "DELETE" }),

    repos: {
      list: () => request<{ repos: SkillRepo[] }>("/skills/repos", { cache: "no-store" }),
      create: (data: SkillRepoIn) =>
        request<SkillRepo>("/skills/repos", { method: "POST", body: JSON.stringify(data) }),
      update: (id: string, patch: SkillRepoPatch) =>
        request<SkillRepo>(`/skills/repos/${encodeURIComponent(id)}`, {
          method: "PATCH",
          body: JSON.stringify(patch),
        }),
      delete: (id: string) =>
        request<{ deleted: boolean }>(`/skills/repos/${encodeURIComponent(id)}`, { method: "DELETE" }),
    },
  },

  // Filesystem browse — backs the folder-picker dialog in the Documents
  // panel. Lists immediate subdirectories at an absolute path.
  fs: {
    browse: (p?: string) => {
      const qs = p ? `?path=${encodeURIComponent(p)}` : "";
      return request<{
        path: string;
        parent: string | null;
        home: string;
        entries: { name: string; path: string }[];
      }>(`/fs/browse${qs}`);
    },
  },

  githubCopilotAuth: {
    status: () => request<{ signed_in: boolean; stored_at: string | null }>("/providers/github-copilot/auth"),
    start: () => request<{ device_code: string; user_code: string; verification_uri: string; expires_in: number; interval: number }>(
      "/providers/github-copilot/auth", { method: "POST", body: "{}" },
    ),
    poll: (device_code: string) => request<{ status: string; access_token?: string; error?: string }>(
      "/providers/github-copilot/auth", { method: "PUT", body: JSON.stringify({ device_code }) },
    ),
    signOut: () => request<{ deleted: boolean }>("/providers/github-copilot/auth", { method: "DELETE" }),
  },

  bridges: {
    kinds: () => request<BridgeModuleInfo[]>("/bridges/kinds"),
    list: () => request<Bridge[]>("/bridges"),
    get: (id: string) => request<Bridge>(`/bridges/${encodeURIComponent(id)}`),
    create: (data: BridgeIn) =>
      request<Bridge>("/bridges", { method: "POST", body: JSON.stringify(data) }),
    update: (id: string, patch: BridgePatch) =>
      request<Bridge>(`/bridges/${encodeURIComponent(id)}`, { method: "PATCH", body: JSON.stringify(patch) }),
    delete: (id: string) =>
      request<{ deleted: boolean }>(`/bridges/${encodeURIComponent(id)}`, { method: "DELETE" }),
    status: (id: string) => request<BridgeLiveStatus>(`/bridges/${encodeURIComponent(id)}/status`),
    pair: (id: string) =>
      request<{ accepted: boolean }>(`/bridges/${encodeURIComponent(id)}/pair`, { method: "POST", body: "{}" }),
    chats: (id: string) => request<BridgeChatsResponse>(`/bridges/${encodeURIComponent(id)}/chats`),
    lookup: (id: string, input: string) =>
      request<{ chat: import("./types").BridgeChat | null }>(
        `/bridges/${encodeURIComponent(id)}/lookup`,
        { method: "POST", body: JSON.stringify({ input }) },
      ),

    routes: {
      list: (bridge_id: string) =>
        request<BridgeRoute[]>(`/bridges/${encodeURIComponent(bridge_id)}/routes`),
      create: (bridge_id: string, data: BridgeRouteIn) =>
        request<BridgeRoute>(`/bridges/${encodeURIComponent(bridge_id)}/routes`, {
          method: "POST", body: JSON.stringify(data),
        }),
      update: (bridge_id: string, route_id: string, patch: BridgeRoutePatch) =>
        request<BridgeRoute>(
          `/bridges/${encodeURIComponent(bridge_id)}/routes/${encodeURIComponent(route_id)}`,
          { method: "PATCH", body: JSON.stringify(patch) },
        ),
      delete: (bridge_id: string, route_id: string) =>
        request<{ deleted: boolean }>(
          `/bridges/${encodeURIComponent(bridge_id)}/routes/${encodeURIComponent(route_id)}`,
          { method: "DELETE" },
        ),
    },

    ignores: {
      list: (bridge_id: string) =>
        request<import("./types").BridgeIgnore[]>(
          `/bridges/${encodeURIComponent(bridge_id)}/ignores`,
        ),
      add: (bridge_id: string, data: import("./types").BridgeIgnoreIn) =>
        request<import("./types").BridgeIgnore>(
          `/bridges/${encodeURIComponent(bridge_id)}/ignores`,
          { method: "POST", body: JSON.stringify(data) },
        ),
      remove: (bridge_id: string, remote_jid: string) =>
        request<{ deleted: boolean }>(
          `/bridges/${encodeURIComponent(bridge_id)}/ignores/${encodeURIComponent(remote_jid)}`,
          { method: "DELETE" },
        ),
    },
  },

  tailscale: {
    status: () => request<import("./types").TailscaleStatus>("/tailscale"),
  },

  harnesses: {
    list: () => cachedValue(harnessListCache, () => request<HarnessListResponse>("/harnesses")),
    get: (id: string) => request<Harness>(`/harnesses/${encodeURIComponent(id)}`),
    create: async (data: HarnessIn) => {
      const result = await request<Harness>("/harnesses", { method: "POST", body: JSON.stringify(data) });
      invalidateCache(harnessListCache);
      return result;
    },
    update: async (id: string, patch: HarnessPatch) => {
      const result = await request<Harness>(`/harnesses/${encodeURIComponent(id)}`, {
        method: "PATCH",
        body: JSON.stringify(patch),
      });
      invalidateCache(harnessListCache);
      return result;
    },
    delete: async (id: string) => {
      const result = await request<{ deleted: boolean }>(`/harnesses/${encodeURIComponent(id)}`, { method: "DELETE" });
      invalidateCache(harnessListCache);
      return result;
    },
    setDefault: async (id: string) => {
      const result = await request<{ id: string }>("/harnesses/default", {
        method: "PUT",
        body: JSON.stringify({ id }),
      });
      invalidateCache(harnessListCache);
      return result;
    },
  },

  proxy: {
    get: () => request<import("./types").ProxyConfigEnvelope>("/proxy-config"),
    save: (input: import("./types").ProxyConfigInput) =>
      request<import("./types").ProxyConfigEnvelope>("/proxy-config", {
        method: "PUT",
        body: JSON.stringify(input),
      }),
    clear: () =>
      request<import("./types").ProxyConfigEnvelope & { deleted: boolean }>("/proxy-config", {
        method: "DELETE",
      }),
  },

  allowedSites: {
    list: () =>
      request<{ sites: import("./types").AllowedSiteStatus[] }>("/allowed-sites"),
    add: (input: { hostname: string; ssrf_bypass?: boolean }) =>
      request<{ site: import("./types").AllowedSiteStatus }>("/allowed-sites", {
        method: "POST",
        body: JSON.stringify(input),
      }),
    remove: (hostname: string) =>
      request<{ deleted: boolean }>(`/allowed-sites/${encodeURIComponent(hostname)}`, {
        method: "DELETE",
      }),
    setSsrfBypass: (hostname: string, ssrf_bypass: boolean) =>
      request<{ ok: boolean }>(`/allowed-sites/${encodeURIComponent(hostname)}`, {
        method: "PATCH",
        body: JSON.stringify({ ssrf_bypass }),
      }),
  },

  system: {
    // Soft reset: aborts every in-flight LangGraph run without exiting the
    // process. Fast and cheap — no supervisor relaunch, bridges stay up.
    abort: (reason?: string) =>
      request<import("./types").SystemAbortResponse>("/system/abort", {
        method: "POST",
        body: JSON.stringify({ reason }),
      }),
    // Hard reset: schedules process.exit(0) ~250ms after responding so the
    // supervisor (launchd / systemd / Task Scheduler / installed-launcher)
    // can relaunch. No-op UX when running via `npm start` in a foreground
    // shell — the process just exits and the operator restarts by hand.
    restart: (reason?: string) =>
      request<import("./types").SystemRestartResponse>("/system/restart", {
        method: "POST",
        body: JSON.stringify({ reason }),
      }),
  },
};


// ---------------------------------------------------------------------------
// Agent run streaming — CQRS transport (ADR-0008)
// ---------------------------------------------------------------------------
//
// One turn = one POST (submit) + one EventSource (subscribe). The previous
// WS sidecar / SSE-over-POST / SSE-GET-reattach trio is gone; EventSource
// is the only WebKit-native streaming primitive that survives iOS Safari +
// HTTP/2 reverse-proxies (Tailscale serve), so we route every browser
// through it.

export interface SubmitResult {
  /** true iff the server accepted ownership of this turn (HTTP 202). */
  accepted: boolean;
  /** Present on non-2xx outcomes. `run_in_flight` = another tab/device
   *  owns the current turn; caller should re-queue and still subscribe to
   *  observe live deltas. */
  code?: "run_in_flight" | string;
  error?: string;
}

/** POST /threads/:id/run — registers a run and returns immediately. The
 *  caller is expected to follow up with `subscribeRun()` to receive the
 *  chunk stream. Idempotent in the sense that two simultaneous submissions
 *  for the same thread will see one 202 and one 409 (`run_in_flight`). */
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
  const payload: {
    message: string;
    stream_options?: StreamOptions;
    attachments?: ContentPart[];
    hot_since_seq?: number | null;
    channels?: string[];
    message_metadata?: Record<string, unknown>;
  } = { message, stream_options, attachments };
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
  // 2xx = accepted (currently always 202); 409 = already running. We treat
  // every other status as a hard error so the consumer's catch fires.
  if (res.status === 202) {
    // Ack body is irrelevant for the client state machine; return
    // immediately so subscribeRun can start consuming without waiting for
    // body parsing.
    return { accepted: true };
  }
  let body: { code?: string; error?: string } = {};
  try { body = (await res.json()) as { code?: string; error?: string }; } catch { /* */ }
  if (res.status === 409) {
    return { accepted: false, code: body.code ?? "run_in_flight" };
  }
  throw new Error(`${res.status} ${body.error ?? res.statusText}`);
}

/** GET /threads/:id/run — opens an `EventSource` and yields raw `data:`
 *  payloads (one JSON event per yield). Closes the source when the consumer
 *  stops iterating (either via `break` after a terminal `done`/`error`, or
 *  when the abort signal fires).
 *
 *  EventSource handles its own reconnection on transient drops. The
 *  server-side run keeps publishing into the registry across drops, so a
 *  resumed connection replays buffered chunks via `subscribe()` and the
 *  consumer sees the run through to its terminal event.
 *
 *  `stream_options` filter flags ride as query params (`show_tools`,
 *  `show_thinking`); the rest of `StreamOptions` is meaningful only on the
 *  POST and is ignored here.
 */
export function subscribeRun(
  thread_id: string,
  signal: AbortSignal,
  stream_options?: StreamOptions,
  await_continuation = false,
): AsyncGenerator<string> {
  const params = new URLSearchParams();
  const includeTools = stream_options?.filters?.include_tools;
  const includeThinking = stream_options?.filters?.include_thinking;
  if (includeTools === false) params.set("show_tools", "false");
  if (includeThinking === false) params.set("show_thinking", "false");
  if (await_continuation) params.set("await_continuation", "true");
  const qs = params.toString();
  const url = `${BASE}/threads/${thread_id}/run${qs ? `?${qs}` : ""}`;

  return (async function* () {
    const queue: string[] = [];
    const waiters: Array<() => void> = [];
    let done = false;
    let streamError: Error | null = null;
    const notify = () => { while (waiters.length > 0) waiters.shift()?.(); };

    const es = new EventSource(url, { withCredentials: true });
    es.onmessage = (e) => {
      reportServerActivity();
      if (typeof e.data === "string") {
        queue.push(e.data);
        try {
          const parsed = JSON.parse(e.data) as { type?: string };
          if (parsed.type === "done" || parsed.type === "error") {
            done = true;
          }
        } catch { /* let consumer surface parse errors */ }
        notify();
      }
    };
    // EventSource auto-reconnects on transient network drops. We only treat
    // it as a hard error if the *first* connect attempt fails (no successful
    // 'open' ever fired) — anything after that is a recoverable drop and
    // the server's replay buffer will deliver missed chunks on reconnect.
    // EXCEPT when the browser flips readyState to CLOSED — that's the spec's
    // terminal state (e.g. the reconnect attempt got a 404 because the run
    // finished + TTL-evicted), and no further events will ever arrive. If
    // we ignored that case the consumer would hang on the waiter forever
    // and the UI activity label ("Reconnecting…") would never clear.
    let everOpened = false;
    es.onopen = () => {
      reportServerActivity();
      everOpened = true;
      if (connectTimer !== null) {
        clearTimeout(connectTimer);
        connectTimer = null;
      }
    };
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
      // else: ignore — EventSource will try to reconnect.
    };

    // Connect-timeout safety net: if onopen hasn't fired within the
    // configured window the server is unreachable (DNS, TLS handshake
    // stuck, proxy black-holing the GET, dev-server still compiling the
    // route, …). EventSource alone won't surface that — it stays in
    // CONNECTING forever, retrying silently. Force the iterator to fail
    // so the caller's catch/finally can release the UI gate. The window
    // is tunable via JARELA_SSE_CONNECT_TIMEOUT_MS (default 30s) so dev
    // cold-compiles and slow proxies don't false-positive.
    const connectTimeoutMs = runtimeConfig().sseConnectTimeoutMs;
    let connectTimer: ReturnType<typeof setTimeout> | null = setTimeout(() => {
      connectTimer = null;
      if (!everOpened && !done) {
        // User-facing: this surfaces verbatim in the chat error toast via
        // useSSE → setError(String(err)). Avoid jargon ("EventSource") and
        // name the actual symptom — the server didn't open the response
        // stream within the connect window.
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
      if (connectTimer !== null) {
        clearTimeout(connectTimer);
        connectTimer = null;
      }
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
      if (connectTimer !== null) clearTimeout(connectTimer);
      signal.removeEventListener("abort", onAbort);
      try { es.close(); } catch { /* */ }
    }
  })();
}