import type { StructuredToolInterface } from "@langchain/core/tools";
import type { MCPAdapterConfig } from "@langchain/mcp-adapters";
import { removeToolsFromAgentConfigs } from "@/lib/stores/agent-configs";
import {
  listMcpServers,
  setMcpServerError,
  type McpServerRow,
  type McpHttpSpec,
  type McpStdioSpec,
} from "@/lib/stores/mcp-servers";
import { getInjectedSubprocessEnv } from "@/lib/env/allowlist";
import { recordToolsetChangesForAgents } from "@/lib/lifecycle/system-signals";
import { getFullShellEnv } from "@/lib/tools/security/subprocess-env";
import { errorMessage } from "@/lib/utils/error";
import { includeMcpStructuredContent } from "./tool-results";
import { detectToolsetChanges } from "./toolset-change";

// Singleton MCP client manager: connects enabled servers on first access,
// caches their tools, and rebuilds after invalidateMcpTools().

type Closable = { close: () => Promise<void> };

let cachedTools: StructuredToolInterface[] | null = null;
let cacheKey = "";
let pending: Promise<StructuredToolInterface[]> | null = null;
let activeClient: Closable | null = null;
// Bumped by invalidateMcpTools() so a stale in-flight load can detect it was superseded.
let generation = 0;

// Failed connections are retried on later calls with exponential backoff.
const RETRY_BASE_MS = 5_000;
const RETRY_MAX_MS = 60_000;
const RECONNECT_ERROR_PATTERN =
  /connection closed|not connected|transport (?:closed|error)|server process (?:exited|closed)|MCP error -32000|ECONNREFUSED|ECONNRESET|EPIPE|socket hang up|fetch failed|failed to connect/i;

type ToolInvoke = (input: unknown, config?: unknown) => Promise<unknown>;

const wrappedTools = new WeakSet<object>();
const reconnectingTools = new Set<string>();
let failedServers = new Set<string>();
let retryDelayMs = 0;
let retryAt = 0;
let reconnectInFlight: Promise<StructuredToolInterface[]> | null = null;

// Tool-name sets from each server's last successful load. Failed and stale
// loads never touch this map, so a same-toolset reconnect stays silent.
const lastToolNamesByServer = new Map<string, ReadonlySet<string>>();

export interface McpToolMeta {
  category?: string;
  group?: string;
  credentials_required?: string[];
  integration?: string;
  server_name?: string;
}
const mcpToolMeta = new Map<string, McpToolMeta>();

/**
 * Declared metadata for an MCP tool, read from its MCP `annotations`.
 * Stale values survive invalidation on purpose so the credentials badge stays visible.
 */
export function getMcpToolMeta(name: string): McpToolMeta | undefined {
  return mcpToolMeta.get(name);
}

function specHash(rows: McpServerRow[]): string {
  return rows
    .filter((r) => r.enabled === 1)
    .sort((a, b) => a.name.localeCompare(b.name))
    .map((r) => `${r.name}:${r.transport}:${r.spec}`)
    .join("|");
}

function resetRetryState(): void {
  failedServers = new Set();
  retryDelayMs = 0;
  retryAt = 0;
}

function noteLoadFailures(failedNames: string[]): void {
  if (failedNames.length === 0) {
    resetRetryState();
    return;
  }
  failedServers = new Set(failedNames);
  retryDelayMs = retryDelayMs > 0 ? Math.min(retryDelayMs * 2, RETRY_MAX_MS) : RETRY_BASE_MS;
  retryAt = Date.now() + retryDelayMs;
}

// @langchain/mcp-adapters nests annotations under metadata.annotations or spreads them into metadata.
function toolAnnotations(mcpTool: StructuredToolInterface): Record<string, unknown> {
  const metadata = (mcpTool as { metadata?: Record<string, unknown> }).metadata ?? {};
  return typeof metadata.annotations === "object" && metadata.annotations !== null
    ? metadata.annotations as Record<string, unknown>
    : metadata;
}

function toolMeta(mcpTool: StructuredToolInterface, serverName: string): McpToolMeta {
  const ann = toolAnnotations(mcpTool);
  const str = (value: unknown) => (typeof value === "string" ? value : undefined);
  return {
    category: str(ann.category),
    group: str(ann.group),
    credentials_required: Array.isArray(ann.credentials_required)
      ? ann.credentials_required.filter((c): c is string => typeof c === "string")
      : undefined,
    integration: str(ann.integration),
    server_name: serverName,
  };
}

function reconnectMcpTools(): Promise<StructuredToolInterface[]> {
  reconnectInFlight ??= (async () => {
    invalidateMcpTools();
    return getMcpTools();
  })().finally(() => {
    reconnectInFlight = null;
  });
  return reconnectInFlight;
}

/**
 * Wrap an MCP tool so a dead transport triggers one adapter rebuild and retry.
 * Server-reported tool failures come back as results, so a thrown connection
 * error means the client/child process is gone.
 */
function wrapToolForReconnect(mcpTool: StructuredToolInterface, serverName: string): StructuredToolInterface {
  if (wrappedTools.has(mcpTool) || typeof mcpTool.invoke !== "function") return mcpTool;

  const originalFn = mcpTool.invoke as unknown as ToolInvoke;
  const key = `${serverName}\u0000${mcpTool.name}`;
  wrappedTools.add(mcpTool);

  (mcpTool as unknown as { invoke: ToolInvoke }).invoke = async (input, config) => {
    try {
      return await originalFn.call(mcpTool, input, config);
    } catch (error) {
      if (!RECONNECT_ERROR_PATTERN.test(errorMessage(error)) || reconnectingTools.has(key)) throw error;
      reconnectingTools.add(key);
      try {
        const refreshed = await reconnectMcpTools().catch(() => { throw error; });
        const replacement = refreshed.find(
          (candidate) => candidate.name === mcpTool.name && getMcpToolMeta(candidate.name)?.server_name === serverName,
        );
        if (!replacement) throw error;
        const ann = toolAnnotations(mcpTool);
        if (ann.readOnlyHint !== true && ann.idempotentHint !== true) {
          throw new Error(
            `${errorMessage(error)} (MCP connection re-established; tool was not retried because it may have side effects)`,
          );
        }
        return await (replacement as unknown as { invoke: ToolInvoke }).invoke(input, config);
      } finally {
        reconnectingTools.delete(key);
      }
    }
  };

  return mcpTool;
}

// Diff successful loads against the baseline, advance it, and notify agents.
// First load seeds silently; failed and stale loads never reach this helper.
function reportToolsetChanges(loaded: ReadonlyMap<string, ReadonlySet<string>>): void {
  const changes = detectToolsetChanges(lastToolNamesByServer, loaded);
  for (const [serverName, names] of loaded) lastToolNamesByServer.set(serverName, names);
  if (changes.length === 0) return;
  // Signals are advisory: a failed notification must never fail the tool load.
  try {
    recordToolsetChangesForAgents(changes);
  } catch (err) {
    console.error("[mcp] toolset change notification failed:", errorMessage(err));
  }
}

function toServerConfig(row: McpServerRow): MCPAdapterConfig["servers"][string] {
  const spec = JSON.parse(row.spec) as McpStdioSpec | McpHttpSpec;
  if (row.transport === "stdio") {
    const s = spec as McpStdioSpec;
    return {
      transport: "stdio",
      command: s.command,
      args: s.args ?? [],
      mode: "auto",
      elicitation: false,
      env: buildSubprocessEnv(s.env ?? {}),
    };
  }
  const s = spec as McpHttpSpec;
  return { transport: "http", url: s.url, headers: s.headers ?? {}, mode: "auto", elicitation: false };
}

interface LoadResult {
  tools: StructuredToolInterface[];
  failedNames: string[];
  meta: Map<string, McpToolMeta>;
  // Successful loads only; a failed server neither diffs nor moves the baseline.
  loadedToolNames: Map<string, ReadonlySet<string>>;
  clients: Closable[];
}

// One adapter per server so a single broken server cannot poison the others.
async function loadServers(enabled: McpServerRow[]): Promise<LoadResult> {
  const { MCPAdapter } = await import("@langchain/mcp-adapters");
  const result: LoadResult = { tools: [], failedNames: [], meta: new Map(), loadedToolNames: new Map(), clients: [] };

  for (const row of enabled) {
    let serverConfig: MCPAdapterConfig["servers"][string];
    try {
      serverConfig = toServerConfig(row);
    } catch (err) {
      setMcpServerError(row.name, `bad spec: ${errorMessage(err)}`);
      continue;
    }

    try {
      const client = new MCPAdapter({
        servers: { [row.name]: serverConfig },
        throwOnLoadError: false,
        prefixToolNameWithServerName: false,
        onConnectionError: "throw",
        afterToolCall: includeMcpStructuredContent,
      });
      const serverTools = (await client.listTools()) as unknown as StructuredToolInterface[];
      result.tools.push(...serverTools.map((tool) => wrapToolForReconnect(tool, row.name)));
      for (const t of serverTools) result.meta.set(t.name, toolMeta(t, row.name));
      // Mark success only after all tools and metadata were processed.
      result.loadedToolNames.set(row.name, new Set(serverTools.map((tool) => tool.name)));
      result.clients.push(client as unknown as Closable);
      setMcpServerError(row.name, null);
    } catch (err) {
      const msg = errorMessage(err);
      console.error(`[mcp] server "${row.name}" failed:`, msg);
      setMcpServerError(row.name, msg);
      result.failedNames.push(row.name);
    }
  }
  return result;
}

export async function getMcpTools(): Promise<StructuredToolInterface[]> {
  const rows = listMcpServers();
  const enabled = rows.filter((r) => r.enabled === 1);
  const key = specHash(rows);

  const retryDue = failedServers.size > 0 && Date.now() >= retryAt;
  if (cachedTools !== null && cacheKey === key && !retryDue) return cachedTools;
  if (pending) return pending;

  if (enabled.length === 0) {
    cachedTools = [];
    cacheKey = key;
    resetRetryState();
    return cachedTools;
  }

  const myGen = generation;

  pending = (async () => {
    if (activeClient) {
      try { await activeClient.close(); } catch { /* swallow */ }
      activeClient = null;
    }

    const loaded = await loadServers(enabled);

    // Superseded by invalidateMcpTools(): discard results; the newer generation owns the baseline.
    if (generation !== myGen) return cachedTools ?? [];

    noteLoadFailures(loaded.failedNames);
    reportToolsetChanges(loaded.loadedToolNames);

    // Atomically replace metadata so callers never see a partial update.
    mcpToolMeta.clear();
    for (const [k, v] of loaded.meta) mcpToolMeta.set(k, v);

    activeClient = {
      close: async () => {
        await Promise.allSettled(loaded.clients.map((c) => c.close()));
      },
    };
    cachedTools = loaded.tools;
    cacheKey = key;
    return loaded.tools;
  })();

  try {
    return await pending;
  } finally {
    pending = null;
  }
}

/**
 * Remove a deleted server's last successfully loaded tool names from every
 * agent config, then clear its baseline so a reused name seeds fresh. The
 * baseline is per process: no baseline means no store call and 0 is returned.
 */
export function pruneMcpServerToolsFromAgents(serverName: string): number {
  const names = lastToolNamesByServer.get(serverName);
  const changed = names && names.size > 0 ? removeToolsFromAgentConfigs([...names]) : 0;
  lastToolNamesByServer.delete(serverName);
  return changed;
}

// Called by API endpoints when a server is added/edited/deleted/toggled.
// mcpToolMeta is intentionally kept until the next load replaces it.
export function invalidateMcpTools(): void {
  cachedTools = null;
  cacheKey = "";
  pending = null;
  generation++;
  resetRetryState();
  if (activeClient) {
    activeClient.close().catch(() => { /* */ });
    activeClient = null;
  }
}

// ── Subprocess environment ──────────────────────────────────────────────────
// Whatever the host can reach, the subprocess can reach: inherit PATH, HOME,
// proxies, and registry config (corporate mirrors), unlike the MCP SDK's minimal env.

// Scrub our own DB path and package auth tokens unless spec.env opts back in.
const SCRUBBED_VARS = new Set(["JARELA_DB_DIR", "NPM_TOKEN", "NODE_AUTH_TOKEN"]);

export function buildSubprocessEnv(userEnv: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};

  // 1. Host env, then the env-sync shell snapshot (covers launchd/systemd service mode).
  for (const [k, v] of [...Object.entries(process.env), ...Object.entries(getFullShellEnv())]) {
    if (typeof v === "string" && !SCRUBBED_VARS.has(k)) out[k] = v;
  }

  // 2. Env-sync credentials from the encrypted store win over stale shell exports.
  Object.assign(out, getInjectedSubprocessEnv());

  // 3. Per-server spec.env always wins.
  for (const [k, v] of Object.entries(userEnv)) {
    if (typeof v === "string") out[k] = v;
  }

  return out;
}
