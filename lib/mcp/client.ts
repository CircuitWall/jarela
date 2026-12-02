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

// Singleton MCP client manager. Connects to enabled servers on first access,
// caches the resulting StructuredTools, and invalidates on configuration
// changes (when the API CRUD endpoints touch the table they call refresh()).
//
// We intentionally don't keep stdio child processes alive forever — the
// MultiServerMCPClient owns connections, and if a server is disabled or
// removed we close the existing client and rebuild on next access.

let cachedTools: StructuredToolInterface[] | null = null;
let cacheKey = "";          // hash of the enabled server set; cache invalidated on change
let pending: Promise<StructuredToolInterface[]> | null = null;
let activeClient: { close: () => Promise<void> } | null = null;
// Incremented by invalidateMcpTools(); captured by getMcpTools() at the start
// of each async run so a stale in-flight promise can detect it was superseded.
let generation = 0;

// Failed connections are retried on later calls with exponential backoff.
// This keeps a temporarily unavailable server from staying missing for the
// life of the process.
const RETRY_BASE_MS = 5_000;
const RETRY_MAX_MS = 60_000;
const RECONNECT_ERROR_PATTERN =
  /connection closed|not connected|transport (?:closed|error)|server process (?:exited|closed)|MCP error -32000|ECONNREFUSED|ECONNRESET|EPIPE|socket hang up|fetch failed|failed to connect/i;

type ToolInvoke = (input: unknown, config?: unknown) => Promise<unknown>;

interface ToolReconnectMark {
  serverName: string;
  originalInvoke: ToolInvoke;
}

const toolReconnectMarks = new WeakMap<object, ToolReconnectMark>();
const reconnectingTools = new Set<string>();
let failedServers = new Set<string>();
let retryDelayMs = 0;
let retryAt = 0;
let reconnectInFlight: Promise<StructuredToolInterface[]> | null = null;

// Tool-name sets from each server's last successful load (including the very
// first one). A later successful load whose set differs is reported through
// lib/lifecycle/system-signals so affected agents learn the toolset changed.
// Failed and stale loads never touch this map: keeping the old baseline makes
// a reconnect with the same tools a no-op, and a stale load must not overwrite
// what the newer generation is about to record.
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
 * Return the declared metadata for an MCP tool (category, group,
 * credentials_required). Populated when getMcpTools() connects to servers;
 * sourced from the tool's `metadata` object which @langchain/mcp-adapters
 * populates from the MCP tool's `annotations` field.
 *
 * Returns stale (pre-invalidation) values during reconnect — intentional:
 * stale metadata is better than empty metadata for the credentials badge.
 */
export function getMcpToolMeta(name: string): McpToolMeta | undefined {
  return mcpToolMeta.get(name);
}

function specHash(rows: McpServerRow[]): string {
  // Only enabled servers matter. Order by name so the hash is stable.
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
  retryDelayMs = retryDelayMs > 0
    ? Math.min(retryDelayMs * 2, RETRY_MAX_MS)
    : RETRY_BASE_MS;
  retryAt = Date.now() + retryDelayMs;
}

function isReconnectableError(error: unknown): boolean {
  return RECONNECT_ERROR_PATTERN.test(errorMessage(error));
}

function isRetrySafeTool(mcpTool: StructuredToolInterface): boolean {
  const metadata = (mcpTool as { metadata?: Record<string, unknown> }).metadata;
  const annotations =
    metadata && typeof metadata.annotations === "object" && metadata.annotations !== null
      ? metadata.annotations as Record<string, unknown>
      : metadata;
  return annotations?.readOnlyHint === true || annotations?.idempotentHint === true;
}

function reconnectMcpTools(): Promise<StructuredToolInterface[]> {
  if (!reconnectInFlight) {
    reconnectInFlight = (async () => {
      invalidateMcpTools();
      return getMcpTools();
    })().finally(() => {
      reconnectInFlight = null;
    });
  }
  return reconnectInFlight;
}

/**
 * Wrap an MCP tool so a dead transport triggers one adapter rebuild and retry.
 * Server-reported tool failures are returned as results by the adapter, so a
 * thrown connection error here means the client/child process is gone.
 */
function wrapToolForReconnect(
  mcpTool: StructuredToolInterface,
  serverName: string,
): StructuredToolInterface {
  if (toolReconnectMarks.has(mcpTool as object) || typeof mcpTool.invoke !== "function") {
    return mcpTool;
  }

  const originalFn = mcpTool.invoke as unknown as ToolInvoke;
  const target = mcpTool as unknown as { invoke: ToolInvoke };
  const key = `${serverName}\u0000${mcpTool.name}`;
  toolReconnectMarks.set(mcpTool as object, {
    serverName,
    originalInvoke: (input, config) => originalFn.call(mcpTool, input, config),
  });

  target.invoke = async (input, config) => {
    try {
      return await (toolReconnectMarks.get(mcpTool as object) as ToolReconnectMark)
        .originalInvoke(input, config);
    } catch (error) {
      if (!isReconnectableError(error) || reconnectingTools.has(key)) throw error;
      reconnectingTools.add(key);
      try {
        let refreshed: StructuredToolInterface[];
        try {
          refreshed = await reconnectMcpTools();
        } catch {
          throw error;
        }
        const replacement = refreshed.find(
          (candidate) =>
            candidate.name === mcpTool.name &&
            getMcpToolMeta(candidate.name)?.server_name === serverName,
        );
        if (!replacement) throw error;
        if (!isRetrySafeTool(mcpTool)) {
          throw new Error(
            `${errorMessage(error)} (MCP connection re-established; tool was not retried because it may have side effects)`,
          );
        }
        return await (replacement as unknown as { invoke: ToolInvoke })
          .invoke(input, config);
      } finally {
        reconnectingTools.delete(key);
      }
    }
  };

  return mcpTool;
}

/**
 * Diff successfully loaded servers against the last successful baseline,
 * advance that baseline, and notify affected agents. First load for a server
 * seeds its baseline silently; failed and stale loads never reach this helper.
 */
function reportToolsetChanges(loaded: ReadonlyMap<string, ReadonlySet<string>>): void {
  const changes = detectToolsetChanges(lastToolNamesByServer, loaded);
  for (const [serverName, names] of loaded) {
    lastToolNamesByServer.set(serverName, names);
  }
  if (changes.length === 0) return;
  // Signals are advisory: a failed notification (DB locked, signal store
  // error) must never fail the tool load itself.
  try {
    recordToolsetChangesForAgents(changes);
  } catch (err) {
    console.error("[mcp] toolset change notification failed:", errorMessage(err));
  }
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

  const myGen = generation; // capture before async work; invalidation will increment this

  pending = (async () => {
    // Close prior client if we're rebuilding due to a config change.
    if (activeClient) {
      try { await activeClient.close(); } catch { /* swallow */ }
      activeClient = null;
    }

    const { MCPAdapter } = await import("@langchain/mcp-adapters");

    // Connect each server in its own client so one broken server (e.g. missing
    // `uvx` on PATH, bad API key) doesn't poison the others. Previously a
    // single MCPAdapter.listTools() throw would mark ALL enabled
    // servers with the same error message — confusing because the UI showed
    // e.g. google-maps tagged with the `time` server's connection error.
    const tools: StructuredToolInterface[] = [];
    const failedNames: string[] = [];
    const newMeta = new Map<string, McpToolMeta>(); // built in isolation; written atomically
    // Successful loads of this run only; a server that fails is absent, so it
    // neither contributes a diff nor moves the baseline.
    const loadedToolNames = new Map<string, ReadonlySet<string>>();
    const subClients: Array<{ close: () => Promise<void> }> = [];

    for (const row of enabled) {
      let serverConfig: MCPAdapterConfig["servers"][string];
      try {
        const spec = JSON.parse(row.spec) as McpStdioSpec | McpHttpSpec;
        if (row.transport === "stdio") {
          const s = spec as McpStdioSpec;
          serverConfig = {
            transport: "stdio",
            command: s.command,
            args: s.args ?? [],
            mode: "auto",
            elicitation: false,
            // Inherit host env (PATH, HOME, proxies, registry configs) and
            // layer spec.env on top. See buildSubprocessEnv below.
            env: buildSubprocessEnv(s.env ?? {}),
          };
        } else {
          const s = spec as McpHttpSpec;
          serverConfig = {
            transport: "http",
            url: s.url,
            headers: s.headers ?? {},
            mode: "auto",
            elicitation: false,
          };
        }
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
        tools.push(...serverTools.map((tool) => wrapToolForReconnect(tool, row.name)));
        for (const t of serverTools) {
          const raw = (t as { metadata?: Record<string, unknown> }).metadata ?? {};
          // @langchain/mcp-adapters may nest annotations under metadata.annotations
          // or spread them directly into metadata — handle both shapes.
          const ann = (raw.annotations as Record<string, unknown> | undefined) ?? raw;
          newMeta.set(t.name, {
            category: typeof ann.category === "string" ? ann.category : undefined,
            group: typeof ann.group === "string" ? ann.group : undefined,
            credentials_required: Array.isArray(ann.credentials_required)
              ? ann.credentials_required.filter((c): c is string => typeof c === "string")
              : undefined,
            integration: typeof ann.integration === "string" ? ann.integration : undefined,
            server_name: row.name,
          });
        }
        // Only mark this server as successfully loaded after all of its tools
        // and metadata were processed; a later throw must not seed or move the
        // change baseline.
        loadedToolNames.set(row.name, new Set(serverTools.map((tool) => tool.name)));
        subClients.push(client as unknown as { close: () => Promise<void> });
        setMcpServerError(row.name, null);
      } catch (err) {
        const msg = errorMessage(err);
        console.error(`[mcp] server "${row.name}" failed:`, msg);
        setMcpServerError(row.name, msg);
        failedNames.push(row.name);
      }
    }

    // If invalidateMcpTools() was called while we were connecting, our results
    // are stale — discard them and let the next caller reconnect fresh.
    if (generation !== myGen) return cachedTools ?? [];

    noteLoadFailures(failedNames);

    // Report toolset changes only after the generation check: a stale load
    // must not move the baseline or emit signals for a configuration that was
    // already superseded. First load for a server seeds the baseline silently.
    reportToolsetChanges(loadedToolNames);

    // Atomically replace metadata so callers never see a partial update.
    mcpToolMeta.clear();
    for (const [k, v] of newMeta) mcpToolMeta.set(k, v);

    activeClient = {
      close: async () => {
        await Promise.allSettled(subClients.map((c) => c.close()));
      },
    };
    cachedTools = tools;
    cacheKey = key;
    return tools;
  })();

  try {
    return await pending;
  } finally {
    pending = null;
  }
}

/**
 * Remove a deleted MCP server's last successfully loaded tool names from every
 * agent's allowlist and per-tool credential overrides, then clear that server's
 * baseline. Clearing the baseline makes a later server reusing the name seed on
 * its first load instead of reporting a false toolset change against tools the
 * old server exposed.
 *
 * The baseline is per process: a server deleted before this process loaded it
 * has no baseline, so ids it exposed in an earlier process run are left
 * untouched (documented limitation) and the call returns 0 without touching
 * agent configs.
 */
export function pruneMcpServerToolsFromAgents(serverName: string): number {
  const names = lastToolNamesByServer.get(serverName);
  if (!names || names.size === 0) {
    // An empty baseline cannot be referenced by any agent, but clear it so a
    // later server reusing the name still starts from a clean baseline.
    lastToolNamesByServer.delete(serverName);
    return 0;
  }
  const changed = removeToolsFromAgentConfigs([...names]);
  lastToolNamesByServer.delete(serverName);
  return changed;
}

// Called by API endpoints when a server is added/edited/deleted/toggled so
// the next getAllTools() call re-resolves connections.
export function invalidateMcpTools(): void {
  cachedTools = null;
  cacheKey = "";
  pending = null;   // clear dedup guard so the next caller starts a fresh connect
  generation++;     // signal any in-flight promise to discard its writes
  resetRetryState();
  // mcpToolMeta intentionally NOT cleared: stale metadata (category, group,
  // credentials_required) is better than empty during the reconnect window —
  // the credentials badge stays visible instead of silently disappearing.
  // The map is replaced atomically once the new connection completes.
  if (activeClient) {
    activeClient.close().catch(() => { /* */ });
    activeClient = null;
  }
}

// ── Subprocess environment ──────────────────────────────────────────────────
// Be transparent: whatever the host can reach, the subprocess can reach.
//
// Why this design:
//   - On a clean machine (no JFrog, no special config), uv/npm fall through to
//     their public defaults. Nothing extra needed.
//   - On a corporate machine (JFrog or Artifactory in env / ~/.config/uv/uv.toml /
//     ~/.npmrc), public PyPI/npm are usually blocked at the network layer.
//     The user's existing config is the ONLY thing that works — so inherit it.
//   - Per-server overrides still work: spec.env wins over inherited env, so a
//     user who wants this specific server pinned to a custom registry can do
//     so without affecting everything else.
//
// The MCP SDK's default behavior (a curated minimal env) breaks corporate
// installs because it strips registry env vars; we explicitly opt out of that.

// Only a few env vars are worth scrubbing — the ones that actively confuse
// stdio MCP processes or leak our internal state. Everything else flows.
const SCRUBBED_VARS = new Set([
  // Our own DB path — irrelevant to MCP servers, and exposes our layout.
  "JARELA_DB_DIR",
  // Defensive: don't leak npm/yarn auth tokens into a stdio child unless
  // the server explicitly opted in via spec.env. (Most public MCP packages
  // don't need auth to install.)
  "NPM_TOKEN", "NODE_AUTH_TOKEN",
]);

export function buildSubprocessEnv(userEnv: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};

  // 1. Inherit the host process env wholesale. This carries through:
  //    - PATH (so uvx, npx, python, node are findable)
  //    - HOME (so uv/pip/npm read user-level config files like ~/.config/uv/uv.toml,
  //      ~/.npmrc, ~/.pip/pip.conf — which may pin JFrog, Artifactory, etc.)
  //    - HTTP_PROXY / HTTPS_PROXY / NO_PROXY (corporate proxy routing)
  //    - UV_INDEX_URL / PIP_INDEX_URL / npm_config_registry if the user set
  //      them — letting their JFrog or Artifactory setup work transparently
  //    - Locale, terminal, etc.
  for (const [k, v] of Object.entries(process.env)) {
    if (typeof v !== "string") continue;
    if (SCRUBBED_VARS.has(k)) continue;
    out[k] = v;
  }

  // 1b. Merge in the env-sync full shell-env snapshot (lib/tools/security/subprocess-env.ts).
  //    Covers vars the user's rc files export that never made it into
  //    Jarela's own process.env — e.g. running as a launchd/systemd service.
  for (const [k, v] of Object.entries(getFullShellEnv())) {
    if (SCRUBBED_VARS.has(k)) continue;
    out[k] = v;
  }

  // 2. Inject env-sync-managed credentials from the encrypted integration
  //    store. Service-mode installs (launchd, systemd, brew services)
  //    start with no shell env, so ANTHROPIC_API_KEY / GITHUB_TOKEN / …
  //    have to come from the store or downstream tools see nothing. This
  //    layer goes after process.env so that when the store has been
  //    refreshed by env-sync, the new value wins over a stale shell
  //    export.
  for (const [k, v] of Object.entries(getInjectedSubprocessEnv())) {
    out[k] = v;
  }

  // 3. Per-server spec.env layered on top — user's explicit config always
  //    wins. Use this to (a) supply API keys, (b) pin THIS server to a
  //    specific registry without affecting the rest, or (c) unset something
  //    via empty string.
  for (const [k, v] of Object.entries(userEnv)) {
    if (typeof v === "string") out[k] = v;
  }

  return out;
}
