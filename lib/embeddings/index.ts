import { getProvider } from "@/lib/providers";
import { getModelConfig, getDefaultModelConfig, getModelParams, listModelConfigs, type ModelConfigRow } from "@/lib/stores/model-config";
import {
  getEmbeddingModelConfigName, getEmbeddingVectorsSignature, getMemoryPolicy, isLocalEmbeddingsEnabled,
  setEmbeddingVectorsSignature, type MemoryPolicy,
} from "@/lib/stores/app-settings";
import { getDb } from "@/lib/db";
import { readAppRows } from "@/lib/db/read-pool";
import { RuntimePackageUnavailableError } from "@/lib/dependencies/runtime-package";
import { SENSITIVE_MEMORY_NAMESPACES } from "@/lib/crypto/sensitive";
import { isAdvertisementMemory } from "@/lib/agents/advertisement-contract";
import { CHAT_ARCHIVE_NAMESPACE, parseChatArchiveKey } from "@/lib/stores/chat-archive-key";
import {
  claimMessageEmbeddingJobs,
  completeMessageEmbeddingJob,
  enqueueMessageEmbeddingJob,
  failMessageEmbeddingJob,
  messageEmbeddingSourceHash,
  nextMessageEmbeddingDelayMs,
  skipMessageEmbeddingJob,
} from "@/lib/stores/message-embedding-jobs";
import type { ProviderParams } from "@/lib/providers/types";
import { errorMessage } from "@/lib/utils/error";
import { createContentCache } from "@/lib/cache/keyed-cache";
import { createHash } from "node:crypto";
import {
  extractEmbeddableText, isStructuredMemoryEligible, memoryRecallText, memorySearchText, parseStructuredMemory,
} from "@/lib/memory/record";
import { LOCAL_EMBEDDING_MODEL_ID } from "./constants";
import { embedLocally, type LocalEmbeddingTask } from "./local";
import { LocalModelNotReadyError } from "./local-model";
import { isTerminalEmbedFailure } from "./failure-class";

// Sensitive namespaces (ADR-0005) are never surfaced via recall: their
// values are encrypted at rest, and credentials should not reach agent
// context via semantic search regardless. Internal telemetry (measured model
// speed) is excluded too: it is not user knowledge and should not be embedded,
// recalled, or returned by maintenance scans.
const EXCLUDED_NS = [...SENSITIVE_MEMORY_NAMESPACES, "model-performance"];
const EXCLUDED_NS_PLACEHOLDERS = EXCLUDED_NS.map(() => "?").join(",");

interface EmbeddingClient {
  modelId: string;
  /** Identifies the model that produced a vector; changes when the model does. */
  signature: string;
  cacheScope?: string;
  /** True for the bundled local model; failure classification differs (ADR-0153). */
  local?: boolean;
  embed: (texts: string[]) => Promise<number[][]>;
}

function clientFromConfig(cfg: ModelConfigRow | null): EmbeddingClient | null {
  if (!cfg) return null;
  const params: ProviderParams = getModelParams(cfg);
  const provider = getProvider(cfg.provider);
  if (!provider.embed) return null;
  // Default to a small embedding model for the OpenAI-compatible providers if
  // the chat model_id was used (e.g. "gpt-4o", "claude-..."). Override via
  // params.embedding_model_id.
  const overridden = (params as Record<string, unknown>).embedding_model_id;
  const explicit = typeof overridden === "string" && overridden ? overridden : null;
  // OpenRouter ids are namespaced chat model ids (`vendor/model`). The shared
  // compatibility adapter exposes embed() for every OpenAI-compatible
  // provider, but sending a chat id to /embeddings silently fails. Only use
  // an OpenRouter config when the user explicitly selected an embedding model.
  if (cfg.provider === "openrouter" && !explicit) return null;
  const modelId = explicit ?? (isChatModelId(cfg.model_id) ? "text-embedding-3-small" : cfg.model_id);
  return { modelId, signature: `${cfg.provider}:${modelId}`, embed: (texts) => provider.embed!(modelId, texts, params) };
}

function clientFromName(name: string | null | undefined): EmbeddingClient | null {
  return name ? clientFromConfig(getModelConfig(name)) : null;
}

// Embedding model resolution, first match wins:
// 1. EMBEDDING_MODEL_CONFIG env var → name of a row in model_configs
// 2. the persisted app-level embedding model selection
// 3. the default chat model if it also supports embeddings
// 4. any configured model with embed support. This avoids "silent 0
//    embeddings forever" when the default chat provider (e.g. github-copilot)
//    has no embed API but another model is configured.
// Embedding generation is best-effort: any failure returns null and the caller
// falls back to substring search.
async function resolveConfiguredEmbeddingClient(): Promise<EmbeddingClient | null> {
  const explicitName = process.env.EMBEDDING_MODEL_CONFIG;
  const preferred = clientFromName(explicitName)
    ?? clientFromName(getEmbeddingModelConfigName())
    ?? clientFromConfig(getDefaultModelConfig());
  if (preferred) return preferred;
  for (const cfg of listModelConfigs()) {
    if (explicitName && cfg.name === explicitName) continue;
    const candidate = clientFromConfig(cfg);
    if (candidate) return candidate;
  }
  return null;
}

async function resolveEmbeddingClient(task: LocalEmbeddingTask = "query"): Promise<EmbeddingClient | null> {
  if (isLocalEmbeddingsEnabled()) {
    return {
      modelId: LOCAL_EMBEDDING_MODEL_ID,
      signature: LOCAL_EMBEDDING_MODEL_ID,
      cacheScope: `${LOCAL_EMBEDDING_MODEL_ID}:${task}`,
      local: true,
      embed: (texts) => embedLocally(texts, task),
    };
  }
  return resolveConfiguredEmbeddingClient();
}

function isChatModelId(id: string): boolean {
  return /^(gpt-|claude-|deepseek-chat|deepseek-reasoner)/.test(id);
}

// An embedding is a pure function of (model, text), so a hit can never be
// stale. Worth caching because prepareThreadRun embeds on the critical path
// of every turn — auto-boundary detection alone re-embeds an almost unchanged
// baseline each time — and a warm round-trip is 200-800 ms.
const EMBEDDING_CACHE_ENTRIES = 512;
const embeddingCache = createContentCache<number[]>(EMBEDDING_CACHE_ENTRIES);

function embeddingCacheKey(modelId: string, text: string): string {
  return `${modelId}\u0000${createHash("sha1").update(text).digest("base64")}`;
}

/** @internal — test-only: drop memoised vectors between cases. */
export function _resetEmbeddingCache(): void {
  embeddingCache.clear();
}

async function embedWithClient(
  texts: string[],
  client: EmbeddingClient | null,
): Promise<number[][] | null> {
  if (texts.length === 0) return [];
  if (!client) return null;

  const keys = texts.map((t) => embeddingCacheKey(client.cacheScope ?? client.signature, t));
  const results = keys.map((key) => embeddingCache.get(key));
  // Only misses go over the wire; duplicates inside one batch collapse too.
  const misses = new Map<string, string>();
  keys.forEach((key, i) => {
    if (!results[i]) misses.set(key, texts[i]);
  });
  if (misses.size === 0) return results as number[][];

  try {
    const fetched = await client.embed([...misses.values()]);
    if (!fetched) return null;
    const missKeys = [...misses.keys()];
    const fresh = new Map<string, number[]>();
    for (let j = 0; j < missKeys.length; j++) {
      if (!fetched[j]) return null;
      fresh.set(missKeys[j], fetched[j]);
      embeddingCache.set(missKeys[j], fetched[j]);
    }
    return results.map((hit, i) => hit ?? fresh.get(keys[i])) as number[][];
  } catch (err) {
    console.warn("[embeddings] failed:", errorMessage(err));
    return null;
  }
}

// Stored content (memory entries, chat messages): "passage" side of the
// bundled model when enabled, otherwise the configured provider.
export async function embed(texts: string[]): Promise<number[][] | null> {
  return embedWithClient(texts, await resolveEmbeddingClient("passage"));
}

export async function embedQuery(texts: string[]): Promise<number[][] | null> {
  return embedWithClient(texts, await resolveEmbeddingClient("query"));
}

export async function embedQueryOne(text: string): Promise<number[] | null> {
  const out = await embedQuery([text]);
  return out?.[0] ?? null;
}

export async function embedQueryWithSignature(texts: string[]): Promise<{
  vectors: number[][] | null; modelSignature: string | null;
}> {
  const client = await resolveEmbeddingClient("query");
  return {
    vectors: await embedWithClient(texts, client),
    modelSignature: client?.signature ?? null,
  };
}

export async function embedOne(text: string): Promise<number[] | null> {
  const out = await embed([text]);
  return out?.[0] ?? null;
}

// HTTP status / error message → "should we retry?"
// 429 = rate limit, 5xx = transient server, plus a small set of node fetch
// codes that show up under load. Anything else is a real config / input
// problem that retrying won't fix.
const TRANSIENT_RE = /\b(429|5\d\d|ECONNRESET|ETIMEDOUT|EAI_AGAIN|UND_ERR_(SOCKET|CONNECT_TIMEOUT)|fetch failed)\b/;
function isTransient(err: unknown): boolean {
  // The local inference runtime is an on-demand install (ADR-0122): the user
  // can install the package later, so a missing runtime must keep the job
  // pending through the normal backoff path instead of failing it for good.
  if (err instanceof RuntimePackageUnavailableError) return true;
  if ((err as { transient?: unknown } | null)?.transient === true) return true;
  return TRANSIENT_RE.test(errorMessage(err));
}

async function callEmbedWithRetry(
  client: EmbeddingClient,
  texts: string[],
): Promise<number[][]> {
  // 250ms → 1s → 4s. Three attempts is enough to ride through a brief
  // rate-limit blip without dragging out a whole reindex run.
  const backoffs = [250, 1000, 4000];
  let lastErr: unknown;
  for (let attempt = 0; attempt <= backoffs.length; attempt++) {
    try {
      return await client.embed(texts);
    } catch (err) {
      lastErr = err;
      // A model download does not finish within this backoff; fail fast and
      // let the caller's next pass pick it up.
      if (attempt >= backoffs.length || !isTransient(err) || err instanceof LocalModelNotReadyError) break;
      await new Promise((r) => setTimeout(r, backoffs[attempt]));
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
}

export interface EmbedBestEffortResult {
  /** One slot per input text. `null` means embedding failed for that input. */
  vectors: (number[] | null)[];
  /** First error message seen, useful for surfacing on the source row. */
  error: string | null;
  /** Count of inputs that didn't get a vector. */
  failed: number;
  /**
   * Parallel to `vectors`. True at index i means the failure at that index is
   * non-retryable because the input itself is at fault (ADR-0153) — the caller
   * should stop retrying it rather than resubmitting on every future pass.
   * False for successes and for failures worth retrying later (transient
   * errors, short-response padding, or no provider configured).
   */
  terminal: boolean[];
  /** Model identity needed to associate durable message vectors with their producer. */
  modelSignature: string | null;
}

/**
 * Like `embed()` but resilient: retries transient errors (429/5xx) with
 * exponential backoff, then on persistent failure splits the batch in half
 * and recurses, so one bad input doesn't lose embeddings for every other
 * chunk in the same document.
 *
 * Returns per-input results so the caller can persist whichever vectors
 * came back and report an aggregate count of failures up to the source
 * row instead of swallowing the error.
 */
export async function embedBestEffort(texts: string[]): Promise<EmbedBestEffortResult> {
  if (texts.length === 0) return { vectors: [], error: null, failed: 0, terminal: [], modelSignature: null };
  const client = await resolveEmbeddingClient("passage");
  if (!client) {
    // Missing config, not bad content — fixing the config should let these
    // retry, so this is never a terminal per-item failure.
    return {
      vectors: texts.map(() => null),
      error: "no embedding provider configured",
      failed: texts.length,
      terminal: texts.map(() => false),
      modelSignature: null,
    };
  }
  return { ...(await embedBestEffortInternal(client, texts)), modelSignature: client.signature };
}

async function embedBestEffortInternal(
  client: EmbeddingClient,
  texts: string[],
): Promise<EmbedBestEffortResult> {
  const modelSignature = client.signature;
  try {
    const vectors = await callEmbedWithRetry(client, texts);
    const terminal = texts.map(() => false);
    if (vectors.length === texts.length) return { vectors, error: null, failed: 0, terminal, modelSignature };
    // Provider returned a short array — pad with nulls so indices line up.
    // Which input the provider dropped is not knowable here, so treat this
    // as retryable rather than guessing which slot to mark terminal.
    const padded: (number[] | null)[] = texts.map((_, i) => vectors[i] ?? null);
    const error = `embedding provider returned ${vectors.length}/${texts.length} vectors`;
    return { vectors: padded, error, failed: padded.filter((v) => v === null).length, terminal, modelSignature };
  } catch (err) {
    const msg = errorMessage(err);
    if (texts.length === 1) {
      console.warn("[embeddings] failed:", msg);
      return { vectors: [null], error: msg, failed: 1, terminal: [isTerminalEmbedFailure(err, { transient: isTransient(err), local: client.local === true })], modelSignature };
    }
    // Halve and recurse: a single oversized input shouldn't poison its
    // batchmates. The two halves run sequentially because the typical
    // failure (rate limit) doesn't get better by parallelising.
    const mid = Math.floor(texts.length / 2);
    const left = await embedBestEffortInternal(client, texts.slice(0, mid));
    const right = await embedBestEffortInternal(client, texts.slice(mid));
    return {
      vectors: [...left.vectors, ...right.vectors],
      error: left.error ?? right.error,
      failed: left.failed + right.failed,
      terminal: [...left.terminal, ...right.terminal],
      modelSignature,
    };
  }
}

export function cosine(a: number[], b: number[]): number {
  if (a.length !== b.length || a.length === 0) return 0;
  let dot = 0, na = 0, nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  const denom = Math.sqrt(na) * Math.sqrt(nb);
  return denom === 0 ? 0 : dot / denom;
}

// Jarela is a single long-running process (no multi-instance cache-invalidation
// concern), and recall() runs on every agent turn — re-fetching every embedded
// row and JSON.parse-ing its vector on every call is wasted, repeated work on
// data that rarely changes between turns. The memory cache holds the *parsed*
// vectors in memory for the process lifetime; lib/stores/memory.ts and
// lib/stores/threads.ts keep it current via the upsert/evict calls below right
// after they persist a new embedding, so recall() never re-scans SQLite after
// the first lazy load. Message vectors are never loaded into process memory
// (ADR-0119): recall reads candidates from the read pool, and the exported
// message-cache hooks below are deliberate no-ops.
interface CachedMemoryEmbedding {
  namespace: string; key: string; value: string; embedding: number[]; created_at: string;
}
interface CachedMessageEmbedding {
  msg_id: string; thread_id: string; role: string; content: string; embedding: number[]; created_at: string;
}

let memEmbedCache: Map<string, CachedMemoryEmbedding> | null = null;

function memCacheKey(namespace: string, key: string): string {
  return `${namespace}\u0000${key}`;
}

function loadMemEmbedCache(): Map<string, CachedMemoryEmbedding> {
  if (memEmbedCache) return memEmbedCache;
  const rows = getDb().prepare(
    `SELECT namespace, key, value, embedding, created_at FROM memory_store
      WHERE embedding IS NOT NULL AND namespace NOT IN (${EXCLUDED_NS_PLACEHOLDERS})`,
  ).all(...EXCLUDED_NS) as Array<{ namespace: string; key: string; value: string; embedding: string; created_at: string }>;
  const cache = new Map<string, CachedMemoryEmbedding>();
  for (const r of rows) {
    const vec = parseEmbedding(r.embedding);
    if (!vec) continue;
    cache.set(memCacheKey(r.namespace, r.key), { namespace: r.namespace, key: r.key, value: r.value, embedding: vec, created_at: r.created_at });
  }
  memEmbedCache = cache;
  return cache;
}

type CandidateMessageRow = Omit<CachedMessageEmbedding, "embedding"> & { embedding: string };

function addMessageCandidates(byId: Map<string, CachedMessageEmbedding>, rows: CandidateMessageRow[]): void {
  for (const row of rows) {
    if (byId.has(row.msg_id)) continue;
    const vec = parseEmbedding(row.embedding);
    if (vec) byId.set(row.msg_id, { ...row, embedding: vec });
  }
}

/** FTS5 MATCH expression from the query's meaningful tokens; null when unusable. */
function messageFtsExpression(query: string): string | null {
  const tokens = query.toLowerCase().split(/[^a-z0-9_]+/i)
    .filter((token) => token.length >= 3)
    .slice(0, 8);
  if (tokens.length === 0) return null;
  return tokens.map((token) => `"${token.replace(/"/g, "")}"`).join(" OR ");
}

/**
 * Candidate messages for a recall query, read from the pool instead of being
 * held in process memory:
 *   - scoped: the current thread (full history) plus every thread inside the
 *     recency window, newest first, capped
 *   - deep: newest rows across all history, capped
 *   - plus full-text hits from any age, so a lexical match outside the window
 *     is still a candidate
 *
 * @internal exported for recall-scope tests.
 */
export async function loadMessageCandidates(
  query: string,
  scope: RecallScope,
): Promise<CachedMessageEmbedding[]> {
  const byId = new Map<string, CachedMessageEmbedding>();
  const limit = scope.deep ? DEEP_MESSAGE_CANDIDATES : AUTO_MESSAGE_CANDIDATES;
  const scopeClause = messageScopeClause(scope);
  addMessageCandidates(byId, await readAppRows<CandidateMessageRow>(
    `SELECT msg_id, thread_id, role, content, embedding, created_at
     FROM messages WHERE embedding IS NOT NULL AND transcript_status != 'in_progress'${scopeClause.sql}
     ORDER BY created_at DESC LIMIT ?`,
    [...scopeClause.params, limit],
  ));

  const expression = messageFtsExpression(query);
  if (expression) {
    try {
      addMessageCandidates(byId, await readAppRows<CandidateMessageRow>(
        `SELECT m.msg_id, m.thread_id, m.role, m.content, m.embedding, m.created_at
         FROM messages_fts f JOIN messages m ON m.rowid = f.rowid
         WHERE messages_fts MATCH ? AND m.embedding IS NOT NULL AND m.transcript_status != 'in_progress'
         ORDER BY m.created_at DESC LIMIT ?`,
        [expression, FTS_CANDIDATE_LIMIT],
      ));
    } catch (error) {
      // A malformed expression or a pre-migration database must not break recall.
      console.warn("[embeddings] full-text candidate pass skipped:", errorMessage(error));
    }
  }
  return [...byId.values()];
}

/** Scope predicate for chat-history message queries. */
function messageScopeClause(scope: RecallScope): { sql: string; params: string[] } {
  if (scope.deep) return { sql: "", params: [] };
  const since = new Date(Date.now() - RECALL_RECENT_WINDOW_MS).toISOString();
  return scope.threadId
    ? { sql: " AND (thread_id = ? OR created_at >= ?)", params: [scope.threadId, since] }
    : { sql: " AND created_at >= ?", params: [since] };
}

// Write-through — called right after a caller persists a fresh embedding, so
// the cache reflects it immediately instead of waiting for a full reload.
// No-op before the cache is first populated; loadMemEmbedCache() will pick
// the row up from SQLite on that first load.
export function upsertMemoryEmbedCache(namespace: string, key: string, value: string, embedding: number[], created_at: string): void {
  if (!memEmbedCache || EXCLUDED_NS.includes(namespace)) return;
  memEmbedCache.set(memCacheKey(namespace, key), { namespace, key, value, embedding, created_at });
}

export function evictMemoryEmbedCache(namespace: string, key: string): void {
  memEmbedCache?.delete(memCacheKey(namespace, key));
}

/** Deliberate no-op: message vectors are never held in process memory (ADR-0119). */
export const upsertMessageEmbedCache: (
  msg_id: string, thread_id: string, role: string, content: string, embedding: number[], created_at: string,
) => void = () => {};

/** Deliberate no-op, kept for the bulk-removal callers (ADR-0119). */
export function resetMessageEmbedCache(): void {}

// Bulk memory_store writes — pruneThreadMessages inserts a batch of
// chat_archive rows at /compact time, so dropping the memory cache lets the
// next recall() pick them up from SQLite in one scan rather than threading a
// parsed-vector upsert through two modules.
export function resetMemoryEmbedCache(): void {
  memEmbedCache = null;
}

/** @internal — test-only: force the memory cache to rebuild from SQLite. */
export function _resetEmbedCaches(): void {
  memEmbedCache = null;
}

export interface RecalledMemory {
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

export interface MemorySearchOptions {
  limit?: number;
  policy?: MemoryPolicy;
  /** Which stores to search. Chat includes archived turns. Default "all". */
  sources?: "all" | "memory" | "messages";
  /** Restrict to one memory namespace; chat hits are excluded. */
  namespace?: string;
  /** Also match the query as literal text and rank those hits first. */
  literal?: boolean;
  /** Minimum cosine score for semantic hits; keyword and literal fallbacks retain their own floor. */
  minSimilarity?: number;
  /** Optional separate cosine floor for chat messages. */
  minMessageSimilarity?: number;
  /** Candidate scope for chat history. Automatic recall scopes; memory_search goes deep. */
  scope?: RecallScope;
}

/**
 * Candidate scope for chat-history recall. ADR-0119: the previous shape loaded
 * every embedded message in the process and cosine-scanned it, so recall cost
 * grew with total history and never forgot anything.
 */
export interface RecallScope {
  /**
   * Current thread. Its full history is always a candidate, so a long
   * conversation never loses its own earlier turns to the recency window.
   */
  threadId?: string;
  /** Search all history, newest first, instead of thread + recency window. */
  deep?: boolean;
}

/** Automatic recall covers the current thread plus this recent window. */
const RECALL_RECENT_WINDOW_MS = 30 * 24 * 60 * 60_000;
const AUTO_MESSAGE_CANDIDATES = 2_000;
const DEEP_MESSAGE_CANDIDATES = 5_000;
const FTS_CANDIDATE_LIMIT = 200;

const LITERAL_SCORE = 0.9;
const LITERAL_ROW_LIMIT = 50;
const KEYWORD_ROW_LIMIT = 50;
export const DEFAULT_LOCAL_CHAT_MIN_SIMILARITY = 0.84;

export function getDefaultChatMinSimilarity(): number {
  return isLocalEmbeddingsEnabled() ? DEFAULT_LOCAL_CHAT_MIN_SIMILARITY : 0.25;
}

type MemoryRowLike = { namespace: string; key: string; value: string; created_at: string };
type MessageRowLike = { thread_id: string; role: string; content: string; created_at: string };

interface SearchContext {
  policy: MemoryPolicy;
  namespace?: string;
  scope: RecallScope;
  wantMem: boolean;
  wantMsg: boolean;
  minSimilarity: number;
  minMessageSimilarity: number;
}

// Archived chat turns live in memory_store but are surfaced as chat hits so
// buildRecallContext renders them exactly like a live message (role, thread
// tag, date). A malformed archive key falls through to a plain memory hit.
function toRecalled(r: MemoryRowLike, score: number, ctx: SearchContext): RecalledMemory | null {
  if (isAdvertisementMemory(r.namespace, r.key)) return null;
  if (r.namespace === "app-settings" && r.key === "document_recall_policy") return null;
  if (r.namespace === CHAT_ARCHIVE_NAMESPACE) {
    const parsed = parseChatArchiveKey(r.key);
    if (parsed) {
      return ctx.wantMsg
        ? { source: "message", thread_id: parsed.thread_id, role: parsed.role, content: r.value, score, created_at: r.created_at }
        : null;
    }
  }
  if (!ctx.wantMem) return null;
  const structured = parseStructuredMemory(r.value);
  if (structured && !isStructuredMemoryEligible(structured, ctx.policy)) return null;
  if (!structured && ctx.policy === "important") return null;
  const content = memoryRecallText(r.namespace, r.key, r.value);
  if (content === null) return null;
  return { source: "memory", namespace: r.namespace, key: r.key, content, score, created_at: r.created_at };
}

function messageHit(r: MessageRowLike, score: number, match: RecalledMemory["match"]): RecalledMemory {
  return { source: "message", thread_id: r.thread_id, role: r.role, content: r.content, score, created_at: r.created_at, match };
}

/** Memory rows outside the sensitive namespaces that match `condition`, newest first. */
function queryMemoryRows(condition: string, params: string[], namespace: string | undefined, limit: number): MemoryRowLike[] {
  return getDb().prepare(
    `SELECT namespace, key, value, created_at FROM memory_store
      WHERE ${condition} AND namespace NOT IN (${EXCLUDED_NS_PLACEHOLDERS})${namespace ? " AND namespace=?" : ""}
      ORDER BY updated_at DESC LIMIT ?`,
  ).all(...params, ...EXCLUDED_NS, ...(namespace ? [namespace] : []), limit) as MemoryRowLike[];
}

/** Finished messages inside the recall scope that match `condition`, newest first. */
function queryMessageRows(condition: string, params: string[], scope: RecallScope, limit: number): MessageRowLike[] {
  const scopeClause = messageScopeClause(scope);
  return getDb().prepare(
    `SELECT thread_id, role, content, created_at FROM messages
      WHERE ${condition} AND transcript_status != 'in_progress'${scopeClause.sql}
      ORDER BY created_at DESC LIMIT ?`,
  ).all(...params, ...scopeClause.params, limit) as MessageRowLike[];
}

// Memory entries are small and few; messages are neither, so they come from
// a scoped candidate query on the read pool (ADR-0119).
async function semanticHits(query: string, qVec: number[], ctx: SearchContext): Promise<RecalledMemory[]> {
  const hits: RecalledMemory[] = [];
  for (const r of loadMemEmbedCache().values()) {
    if (ctx.namespace && r.namespace !== ctx.namespace) continue;
    const score = cosine(qVec, r.embedding);
    const hit = score > ctx.minSimilarity ? toRecalled(r, score, ctx) : null;
    if (hit) hits.push({ ...hit, match: "semantic" });
  }
  if (ctx.wantMsg) {
    for (const r of await loadMessageCandidates(query, ctx.scope)) {
      const score = cosine(qVec, r.embedding);
      if (score > ctx.minMessageSimilarity) hits.push(messageHit(r, score, "semantic"));
    }
  }
  return hits;
}

// Keyword overlap on rows still pending embedding (write-then-query case).
// Capped below the embedding floor so a real semantic match always wins.
function keywordHits(query: string, ctx: SearchContext): RecalledMemory[] {
  const tokens = tokenize(query);
  if (tokens.length === 0) return [];
  const hits: RecalledMemory[] = [];
  for (const r of queryMemoryRows("embedding IS NULL", [], ctx.namespace, KEYWORD_ROW_LIMIT)) {
    const probe = toRecalled(r, 0, ctx);
    if (!probe) continue;
    const overlap = keywordOverlap(tokens, probe.content);
    if (overlap > 0) hits.push({ ...probe, score: 0.26 + overlap * 0.1, match: "keyword" });
  }
  if (ctx.wantMsg) {
    for (const r of queryMessageRows("embedding IS NULL", [], ctx.scope, KEYWORD_ROW_LIMIT)) {
      const overlap = keywordOverlap(tokens, r.content);
      if (overlap > 0) hits.push(messageHit(r, 0.26 + overlap * 0.1, "keyword"));
    }
  }
  return hits;
}

// Exact text matches (keys, ids, error codes) that similarity can miss.
function literalHits(query: string, ctx: SearchContext): RecalledMemory[] {
  const needle = query.trim();
  if (needle.length < 2) return [];
  const like = `%${needle.replace(/[\\%_]/g, "\\$&")}%`;
  const hits: RecalledMemory[] = [];
  if (ctx.wantMem || ctx.wantMsg) {
    const condition = "(key LIKE ? ESCAPE '\\' OR value LIKE ? ESCAPE '\\')";
    for (const r of queryMemoryRows(condition, [like, like], ctx.namespace, LITERAL_ROW_LIMIT)) {
      const hit = toRecalled(r, LITERAL_SCORE, ctx);
      if (hit) hits.push({ ...hit, match: "literal" });
    }
  }
  if (ctx.wantMsg) {
    for (const r of queryMessageRows("content LIKE ? ESCAPE '\\'", [like], ctx.scope, LITERAL_ROW_LIMIT)) {
      hits.push(messageHit(r, LITERAL_SCORE, "literal"));
    }
  }
  return hits;
}

// Dedup by a short content prefix. When several entries share the same prefix
// (e.g. multiple revisions of the same fact: "My codename for X is..."),
// keep the most recently updated one rather than the highest-scoring one —
// semantically they're "the same fact" and the user wants the latest version.
function dedupeHits(scored: RecalledMemory[], ctx: SearchContext): RecalledMemory[] {
  const groups = new Map<string, RecalledMemory>();
  for (const s of scored) {
    const floor = s.source === "message" ? ctx.minMessageSimilarity : ctx.minSimilarity;
    if (s.match === "semantic" ? s.score <= floor : s.score <= 0.25) continue;
    const key = `${s.source}:${normalizeForDedup(s.content)}`;
    const existing = groups.get(key);
    if (!existing) {
      groups.set(key, s);
    } else if (s.created_at > existing.created_at) {
      // Keep the newer one but propagate the highest score we've seen for the group
      // so it doesn't lose ranking against stale duplicates.
      groups.set(key, { ...s, score: Math.max(s.score, existing.score) });
    } else if (s.score > existing.score) {
      // Same row found by more than one pass (semantic and literal).
      groups.set(key, { ...existing, score: s.score });
    }
  }
  return [...groups.values()];
}

// The one search behind proactive recall, memory_search, memory_list with a
// search term, and the Memory panel. Compares the query embedding against
// every embedded memory entry and chat message, adds keyword overlap for rows
// still pending embedding, and (when `literal`) exact text matches.
export async function searchMemory(query: string, opts: MemorySearchOptions = {}): Promise<RecalledMemory[]> {
  const { limit = 5, policy = getMemoryPolicy(), sources = "all", namespace, literal = false } = opts;
  const minSimilarity = Math.max(0, Math.min(1, opts.minSimilarity ?? 0.25));
  const ctx: SearchContext = {
    policy,
    namespace,
    scope: opts.scope ?? { deep: true },
    wantMem: sources !== "messages",
    wantMsg: sources !== "memory" && !namespace,
    minSimilarity,
    minMessageSimilarity: Math.max(0, Math.min(1, opts.minMessageSimilarity ?? minSimilarity)),
  };
  const qVec = await embedQueryOne(query);
  const scored = [
    ...(qVec ? await semanticHits(query, qVec, ctx) : []),
    ...keywordHits(query, ctx),
    ...(literal ? literalHits(query, ctx) : []),
  ];
  const results = dedupeHits(scored, ctx)
    .sort((a, b) => b.score - a.score)
    .slice(0, limit);
  // Kick maintenance after the ranking reads so a background re-embed can
  // never rewrite a vector between the candidate scan and the score.
  if (qVec) void reembedStaleVectors(qVec.length);
  return results;
}

/**
 * Proactive recall for one turn: memory policy filtered, no literal pass.
 * Scoped to the current thread plus the recency window so the candidate set
 * does not grow with the whole archive (ADR-0119).
 */
export function recall(
  query: string,
  limit = 5,
  policy: MemoryPolicy = getMemoryPolicy(),
  scope: RecallScope = {},
): Promise<RecalledMemory[]> {
  return searchMemory(query, { limit, policy, scope });
}

// Stored vectors from a previous embedding model silently vanish from recall:
// a different dimension scores 0 in cosine(), and a different model with the
// same dimension scores meaninglessly. Two signals mark them stale — a model
// signature persisted with the settings, and a dimension mismatch against the
// live query vector — and a background pass re-embeds them. The same pass
// embeds rows that never got a vector (written while no model worked).
const REEMBED_BATCH = 32;
const REEMBED_COOLDOWN_MS = 60_000;
const NULL_SCAN_INTERVAL_MS = 10 * 60_000;
const NULL_BACKFILL_LIMIT = 500;
// Candidate scans against `messages` are paged: recall() runs this pass on
// every turn, so each query is capped and rate-limited by its own timestamp.
const MESSAGE_CANDIDATE_LIMIT = 200;
// Raw-SQL settings rows are intentionally stored without a vector.
const NULL_BACKFILL_SKIP_NS = [...EXCLUDED_NS, "app-settings"];
// json_array_length() raises "malformed JSON" in node:sqlite instead of
// returning NULL, so guard it with CASE; invalid JSON counts as a mismatch
// worth re-embedding.
const DIMENSION_MISMATCH_SQL = "(CASE WHEN json_valid(embedding) THEN json_array_length(embedding) != ? ELSE 1 END)";

export interface ReembedStatus {
  running: boolean;
  total: number;
  done: number;
  error: string | null;
}

const reembedStatus: ReembedStatus = { running: false, total: 0, done: 0, error: null };
let reembedBlockedUntil = 0;
// Each paged scan has its own cooldown: the null-embedding and
// dimension-mismatch scans are independent because searchMemory passes `dim`
// on every recall, and the memory dimension scan is SQL-only (the full memory
// cache is only loaded on a signature change).
const IDLE_SCANS = { messageNull: 0, messageDim: 0, memoryNull: 0, memoryDim: 0 };
const scanAt = { ...IDLE_SCANS };
// Memory rows already rewritten under this model signature are skipped when
// a retry resumes after a partial failure.
const memoryReembedDone = new Set<string>();
let memoryReembedDoneSignature: string | null = null;

export function getReembedStatus(): ReembedStatus {
  return { ...reembedStatus };
}

let messageEmbeddingQueuePromise: Promise<number> | null = null;
let messageEmbeddingRetryTimer: ReturnType<typeof setTimeout> | null = null;

function scheduleMessageEmbeddingRetry(): void {
  if (messageEmbeddingRetryTimer) clearTimeout(messageEmbeddingRetryTimer);
  const delayMs = nextMessageEmbeddingDelayMs();
  if (delayMs === null) return;
  messageEmbeddingRetryTimer = setTimeout(() => {
    messageEmbeddingRetryTimer = null;
    void processMessageEmbeddingJobs().catch((err) => console.warn("[embeddings] message retry failed:", err));
  }, delayMs);
  messageEmbeddingRetryTimer.unref?.();
}

type MessageEmbeddingJob = ReturnType<typeof claimMessageEmbeddingJobs>[number];

/** Embeds one claimed batch and records each outcome; returns how many completed. */
async function embedMessageJobs(jobs: MessageEmbeddingJob[]): Promise<number> {
  const result = await embedBestEffort(jobs.map((job) => extractEmbeddableText(job.content)));
  let completed = 0;
  jobs.forEach((job, index) => {
    const vector = result.vectors[index];
    if (vector && result.modelSignature) {
      if (completeMessageEmbeddingJob(job, vector, result.modelSignature)) completed++;
    } else {
      failMessageEmbeddingJob(job, result.error ?? "embedding failed", result.terminal[index] ?? false, result.modelSignature);
    }
  });
  return completed;
}

async function drainMessageEmbeddingJobs(): Promise<number> {
  let completed = 0;
  while (true) {
    const jobs = claimMessageEmbeddingJobs();
    if (jobs.length === 0) {
      scheduleMessageEmbeddingRetry();
      return completed;
    }
    const currentJobs = jobs.filter((job) => {
      if (messageEmbeddingSourceHash(job.content) === job.source_hash) return true;
      enqueueMessageEmbeddingJob(job.message_id, job.content, true);
      return false;
    });
    const embeddable = currentJobs.filter((job) => extractEmbeddableText(job.content).trim().length > 0);
    for (const job of currentJobs) {
      if (!embeddable.includes(job)) skipMessageEmbeddingJob(job);
    }
    if (embeddable.length > 0) completed += await embedMessageJobs(embeddable);
  }
}

export function processMessageEmbeddingJobs(): Promise<number> {
  if (messageEmbeddingQueuePromise) return messageEmbeddingQueuePromise;
  if (messageEmbeddingRetryTimer) clearTimeout(messageEmbeddingRetryTimer);
  messageEmbeddingRetryTimer = null;
  messageEmbeddingQueuePromise = drainMessageEmbeddingJobs().catch((err) => {
    scheduleMessageEmbeddingRetry();
    throw err;
  }).finally(() => {
    messageEmbeddingQueuePromise = null;
  });
  return messageEmbeddingQueuePromise;
}

/** @internal — test-only. */
export function _resetReembedState(): void {
  Object.assign(reembedStatus, { running: false, total: 0, done: 0, error: null });
  Object.assign(scanAt, IDLE_SCANS);
  reembedBlockedUntil = 0;
  memoryReembedDone.clear();
  memoryReembedDoneSignature = null;
}

function memoryEmbedText(r: { namespace: string; key: string; value: string }): string {
  // Archived chat turns were embedded from the message text, not as a memory entry.
  if (r.namespace === CHAT_ARCHIVE_NAMESPACE) return extractEmbeddableText(r.value);
  let parsed: unknown = r.value;
  try { parsed = JSON.parse(r.value); } catch { /* legacy plain text */ }
  return `${r.namespace}/${r.key}: ${memorySearchText(r.namespace, r.key, parsed)}`;
}

function memoryDoneKey(r: MemoryRowLike): string {
  return `m\0${r.namespace}\0${r.key}`;
}

interface MessageCandidateRow {
  msg_id: string;
  content: string;
}

/**
 * Runs `scan` at most once per scan interval. A full page means more may be
 * waiting, so it clears the cooldown and the next call scans again.
 */
async function pagedScan<T>(name: keyof typeof scanAt, limit: number, scan: () => T[] | Promise<T[]>): Promise<T[]> {
  if (Date.now() - scanAt[name] < NULL_SCAN_INTERVAL_MS) return [];
  scanAt[name] = Date.now();
  const rows = await scan();
  if (rows.length === limit) scanAt[name] = 0;
  return rows;
}

// Message candidates are selected in SQL on the read pool instead of parsing
// every stored vector in JS (12k+ rows froze the event loop).
async function staleMessageTargets(changed: boolean, dim: number | undefined): Promise<MessageCandidateRow[]> {
  const targets = [...await pagedScan("messageNull", MESSAGE_CANDIDATE_LIMIT, () => readAppRows<MessageCandidateRow>(
    `SELECT msg_id, content FROM messages
      WHERE embedding IS NULL AND transcript_status != 'in_progress' AND TRIM(content) != ''
      ORDER BY created_at DESC LIMIT ?`,
    [MESSAGE_CANDIDATE_LIMIT],
  ))];
  if (changed) {
    // Explicit model swap: every embedded message is stale, so enqueue all
    // of them (rare path, not paged).
    targets.push(...await readAppRows<MessageCandidateRow>(
      `SELECT msg_id, content FROM messages
        WHERE embedding IS NOT NULL AND transcript_status != 'in_progress' AND TRIM(content) != ''
        ORDER BY created_at DESC`,
    ));
  } else if (dim !== undefined) {
    targets.push(...await pagedScan("messageDim", MESSAGE_CANDIDATE_LIMIT, () => readAppRows<MessageCandidateRow>(
      `SELECT msg_id, content FROM messages
        WHERE embedding IS NOT NULL AND transcript_status != 'in_progress' AND ${DIMENSION_MISMATCH_SQL}
        ORDER BY created_at DESC LIMIT ?`,
      [dim, MESSAGE_CANDIDATE_LIMIT],
    )));
  }
  return targets;
}

async function staleMemoryTargets(changed: boolean, dim: number | undefined): Promise<MemoryRowLike[]> {
  // Only a model swap rewrites every memory vector, so that is the only path
  // that needs the parsed-vector cache in process memory. The common path
  // never loads it; the scans below are SQL-only.
  const targets: MemoryRowLike[] = changed ? [...loadMemEmbedCache().values()] : [];
  const skip = NULL_BACKFILL_SKIP_NS.map(() => "?").join(",");
  targets.push(...await pagedScan("memoryNull", NULL_BACKFILL_LIMIT, () => getDb().prepare(
    `SELECT namespace, key, value, created_at FROM memory_store
      WHERE embedding IS NULL AND namespace NOT IN (${skip}) ORDER BY updated_at DESC LIMIT ?`,
  ).all(...NULL_BACKFILL_SKIP_NS, NULL_BACKFILL_LIMIT) as MemoryRowLike[]));
  if (!changed && dim !== undefined) {
    targets.push(...await pagedScan("memoryDim", NULL_BACKFILL_LIMIT, () => readAppRows<MemoryRowLike>(
      `SELECT namespace, key, value, created_at FROM memory_store
        WHERE embedding IS NOT NULL AND namespace NOT IN (${EXCLUDED_NS_PLACEHOLDERS}) AND ${DIMENSION_MISMATCH_SQL}
        ORDER BY updated_at DESC LIMIT ?`,
      [...EXCLUDED_NS, dim, NULL_BACKFILL_LIMIT],
    )));
  }
  return targets.filter((r) => !memoryReembedDone.has(memoryDoneKey(r)));
}

async function rewriteMemoryVectors(targets: MemoryRowLike[]): Promise<void> {
  const db = getDb();
  for (let i = 0; i < targets.length; i += REEMBED_BATCH) {
    const batch = targets.slice(i, i + REEMBED_BATCH);
    const vecs = await embed(batch.map(memoryEmbedText));
    if (!vecs) throw new Error("embedding provider unavailable");
    batch.forEach((r, j) => {
      const rows = db.prepare("UPDATE memory_store SET embedding=? WHERE namespace=? AND key=? AND value=?")
        .run(JSON.stringify(vecs[j]), r.namespace, r.key, r.value).changes;
      if (rows > 0) upsertMemoryEmbedCache(r.namespace, r.key, r.value, vecs[j], r.created_at);
      memoryReembedDone.add(memoryDoneKey(r));
    });
    reembedStatus.done += batch.length;
  }
}

/**
 * Re-embeds memory and message vectors that don't belong to the active model
 * and backfills rows that never had one. Pass `dim` (the live query vector
 * length) to also catch message dimension mismatches. Safe to call often: it
 * no-ops when nothing is pending, while one is running, and for a minute after
 * a failure; the null-embedding and dimension-mismatch scans each run at most
 * every ten minutes.
 */
export async function reembedStaleVectors(dim?: number): Promise<void> {
  if (reembedStatus.running || Date.now() < reembedBlockedUntil) return;
  reembedStatus.running = true;
  try {
    const signature = (await resolveEmbeddingClient("passage"))?.signature ?? null;
    if (!signature) return;
    const stored = getEmbeddingVectorsSignature();
    // First run after upgrade: adopt the current model rather than rewriting everything.
    if (stored === null) setEmbeddingVectorsSignature(signature);
    const changed = stored !== null && stored !== signature;
    if (memoryReembedDoneSignature !== signature) {
      memoryReembedDone.clear();
      memoryReembedDoneSignature = signature;
    }

    // force=true resets a previously failed or attempted job to pending, which
    // is how messages terminally failed by a missing runtime get recovered.
    const msgTargets = await staleMessageTargets(changed, dim);
    for (const message of msgTargets) {
      enqueueMessageEmbeddingJob(message.msg_id, message.content, true, signature);
    }
    const memTargets = await staleMemoryTargets(changed, dim);

    reembedStatus.total = memTargets.length + msgTargets.length;
    reembedStatus.done = 0;
    reembedStatus.error = null;
    await rewriteMemoryVectors(memTargets);
    reembedStatus.done += Math.min(msgTargets.length, await processMessageEmbeddingJobs());
    if (changed) {
      // Do not adopt the new signature while any message vector still belongs
      // to the old model: a partial failure would make it invisible to the
      // next pass. The swap path above re-enqueues all old rows, so a later
      // pass retries whatever remains.
      const unfinished = await readAppRows<{ message_id: string }>(
        `SELECT message_id FROM message_embedding_jobs
          WHERE model_signature IS NOT NULL AND model_signature != ? LIMIT 1`,
        [signature],
      );
      if (unfinished.length === 0) setEmbeddingVectorsSignature(signature);
    }
  } catch (err) {
    reembedStatus.error = errorMessage(err);
    reembedBlockedUntil = Date.now() + REEMBED_COOLDOWN_MS;
    console.warn("[embeddings] re-embed failed:", reembedStatus.error);
  } finally {
    reembedStatus.running = false;
  }
}

function normalizeForDedup(text: string): string {
  // First 80 chars after collapsing whitespace — long enough to distinguish
  // different topics but short enough that "My X for Y is FOO" and
  // "My X for Y is BAR" collapse into the same group.
  return text.replace(/\s+/g, " ").trim().toLowerCase().slice(0, 80);
}

const STOP_WORDS = new Set([
  "the", "a", "an", "is", "are", "was", "were", "be", "been", "being", "of", "to", "in",
  "on", "at", "by", "for", "with", "about", "as", "what", "which", "who", "whose", "why",
  "how", "do", "does", "did", "i", "me", "my", "you", "your", "it", "its", "this", "that",
  "and", "or", "but", "if", "then", "than", "so", "have", "has", "had", "can", "will",
]);

function tokenize(text: string): string[] {
  return text
    .toLowerCase()
    .split(/[^a-z0-9_-]+/)
    .filter((w) => w.length >= 3 && !STOP_WORDS.has(w));
}

function keywordOverlap(queryTokens: string[], text: string): number {
  const textLower = text.toLowerCase();
  let hits = 0;
  for (const t of queryTokens) {
    if (textLower.includes(t)) hits++;
  }
  return queryTokens.length === 0 ? 0 : hits / queryTokens.length;
}

function parseEmbedding(raw: string): number[] | null {
  try {
    const arr = JSON.parse(raw) as unknown;
    return Array.isArray(arr) && arr.every((n) => typeof n === "number") ? (arr as number[]) : null;
  } catch {
    return null;
  }
}
