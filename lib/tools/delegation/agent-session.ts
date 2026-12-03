// ADR-0137, ADR-0122

import { randomUUID } from "node:crypto";
import { tool } from "@langchain/core/tools";
import { z } from "zod";
import { isRuntimePackageInstalled } from "@/lib/dependencies/runtime-package";
import { errorMessage } from "@/lib/utils/error";
import { resolveSafetyMode } from "../security/safety";
import { registerLangChainPackage } from "../packages/langchain-package";
import { currentWorkspace, reportToolProgress, type ToolConfig } from "../filesystem/workspace-context";
import { createClaudeAgentSession } from "./claude-agent-session";
import { createCodexAgentSession } from "./codex-agent-session";
import { createCopilotAgentSession } from "./copilot-agent-session";
import {
  AGENT_SESSION_MAX_SESSIONS,
  AGENT_SESSION_MAX_STEPS,
  AGENT_SESSION_PROVIDERS,
  type AgentSessionAdapter,
  type AgentSessionAdapterFactory,
  type AgentSessionApprovals,
  type AgentSessionCreateOptions,
  type AgentSessionProvider,
  type AgentSessionRecord,
  type AgentSessionTurnResult,
} from "./agent-session-types";

const PROVIDER_PACKAGE: Record<AgentSessionProvider, string> = {
  claude: "@anthropic-ai/claude-agent-sdk",
  codex: "@openai/codex-sdk",
  copilot: "@microsoft/copilot-sdk",
};

const DEFAULT_FACTORIES: Record<AgentSessionProvider, AgentSessionAdapterFactory> = {
  claude: createClaudeAgentSession,
  codex: createCodexAgentSession,
  copilot: createCopilotAgentSession,
};

interface SessionEntry extends AgentSessionRecord {
  adapter: AgentSessionAdapter | null;
  chain: Promise<void>;
  turn: Promise<AgentSessionTurnResult> | null;
  turnStarted: Promise<void> | null;
  stopRequested: boolean;
}

const SESSIONS_SYM: unique symbol = Symbol.for("@jarela/agent-sessions");
type GlobalWithSessions = typeof globalThis & { [SESSIONS_SYM]?: Map<string, SessionEntry> };

function registry(): Map<string, SessionEntry> {
  const g = globalThis as GlobalWithSessions;
  if (!g[SESSIONS_SYM]) g[SESSIONS_SYM] = new Map();
  return g[SESSIONS_SYM];
}

let factoryOverride: AgentSessionAdapterFactory | null = null;

export function _setAgentSessionAdapterFactoryForTests(factory: AgentSessionAdapterFactory | null): void {
  factoryOverride = factory;
}

const SESSION_OPTION_KEYS = [
  "maxTurns", "maxBudgetUsd", "sandboxMode", "approvalPolicy", "reasoningEffort", "networkAccess", "webSearch", "mcpServers",
] as const;

function pickDefined<T extends object, K extends keyof T>(source: T, keys: readonly K[]): Partial<Pick<T, K>> {
  return Object.fromEntries(keys.filter((key) => source[key] !== undefined).map((key) => [key, source[key]])) as Partial<Pick<T, K>>;
}

function threadId(config?: ToolConfig): string | undefined {
  const id = config?.configurable?.thread_id;
  return typeof id === "string" && id ? id : undefined;
}

function sessionFor(id: string, config?: ToolConfig): SessionEntry | null {
  const entry = registry().get(id);
  if (!entry) return null;
  const owner = entry.ownerThreadId;
  const caller = threadId(config);
  if (owner && caller && owner !== caller) return null;
  return entry;
}

function activeCount(): number {
  return [...registry().values()].filter((entry) => entry.state === "running" || entry.state === "ready").length;
}

function noteStep(entry: SessionEntry, config: ToolConfig | undefined, step: string): void {
  entry.steps.push(step);
  if (entry.steps.length > AGENT_SESSION_MAX_STEPS) entry.steps.shift();
  entry.updatedAt = Date.now();
  reportToolProgress(config, "agent_session", step);
}

function summarizePrompt(prompt: string): string {
  const compact = prompt.replace(/\s+/g, " ").trim();
  return compact.length > 200 ? `${compact.slice(0, 197)}...` : compact;
}

function beginTurn(entry: SessionEntry, run: (adapter: AgentSessionAdapter) => Promise<AgentSessionTurnResult>): void {
  const adapter = entry.adapter;
  if (!adapter) return;
  entry.state = "running";
  entry.error = null;
  entry.result = null;
  entry.stopRequested = false;
  entry.updatedAt = Date.now();
  let markStarted!: () => void;
  const turnStarted = new Promise<void>((resolve) => { markStarted = resolve; });
  entry.turnStarted = turnStarted;
  const turn = entry.chain.then(() => {
    try {
      return run(adapter);
    } finally {
      markStarted();
    }
  });
  entry.chain = turn.then(() => undefined, () => undefined);
  entry.turn = turn;
  void turn.then(
    (result) => {
      if (entry.turn !== turn || entry.stopRequested) return;
      entry.turn = null;
      entry.turnStarted = null;
      applyResult(entry, result);
    },
    (error) => {
      if (entry.turn !== turn || entry.stopRequested) return;
      entry.turn = null;
      entry.turnStarted = null;
      entry.state = "error";
      entry.error = errorMessage(error);
      entry.updatedAt = Date.now();
    },
  );
}

function applyResult(entry: SessionEntry, result: AgentSessionTurnResult): void {
  entry.result = result.text || entry.result;
  if (result.providerSessionId) entry.providerSessionId = result.providerSessionId;
  entry.approvals = result.approvals;
  entry.state = "ready";
  entry.error = null;
  entry.updatedAt = Date.now();
}

function output(entry: SessionEntry): Record<string, unknown> {
  return {
    ok: true,
    session_id: entry.id,
    provider: entry.provider,
    state: entry.state,
    provider_session_id: entry.providerSessionId,
    cwd: entry.cwd,
    model: entry.model ?? null,
    task_name: entry.taskName ?? null,
    result: entry.result,
    error: entry.error,
    steps: entry.steps.slice(-50),
    approvals: entry.approvals,
    created_at: new Date(entry.createdAt).toISOString(),
    updated_at: new Date(entry.updatedAt).toISOString(),
  };
}

function failure(code: string, error: string, extra: Record<string, unknown> = {}): string {
  return JSON.stringify({ ok: false, code, error, ...extra });
}

function missingPackage(provider: AgentSessionProvider): string {
  const packageName = PROVIDER_PACKAGE[provider];
  return failure("DEPENDENCY_MISSING", `${provider} agent sessions need the "${packageName}" package, which is not installed.`, {
    provider,
    package: packageName,
    install_target: `runtime:${packageName}`,
    hint: "Install it from Settings → Tools → Packages, then retry. The existing *_delegate tools remain available.",
  });
}

export interface StartAgentSessionInput {
  provider: AgentSessionProvider;
  task: string;
  cwd?: string;
  model?: string;
  taskName?: string;
  maxTurns?: number;
  maxBudgetUsd?: number;
  sandboxMode?: "read-only" | "workspace-write" | "danger-full-access";
  approvalPolicy?: "never" | "on-request" | "on-failure" | "untrusted";
  reasoningEffort?: "minimal" | "low" | "medium" | "high";
  networkAccess?: boolean;
  webSearch?: boolean;
  mcpServers?: string[];
}

export async function startAgentSession(input: StartAgentSessionInput, config?: ToolConfig): Promise<string> {
  const safetyMode = resolveSafetyMode();
  if (safetyMode === "safe") {
    return failure("SAFETY_BLOCKED", "agent_session requires JARELA_TOOL_SAFETY to be at least 'mostly_safe'.", { safety_mode: safetyMode });
  }
  const cwd = input.cwd?.trim() || currentWorkspace(config)?.root;
  if (!cwd) {
    return failure("WORKSPACE_REQUIRED", "agent_session needs a project workspace. Call workspace_init first or pass cwd explicitly.");
  }
  const taskName = input.taskName?.trim() || undefined;
  if (activeCount() >= AGENT_SESSION_MAX_SESSIONS) {
    return failure("SESSION_LIMIT", `At most ${AGENT_SESSION_MAX_SESSIONS} agent sessions can be active. Close one first.`);
  }
  if (!isRuntimePackageInstalled(PROVIDER_PACKAGE[input.provider])) return missingPackage(input.provider);

  const entry: SessionEntry = {
    id: `agent_${randomUUID()}`,
    provider: input.provider,
    state: "running",
    cwd,
    ...(input.model ? { model: input.model } : {}),
    ...(taskName ? { taskName } : {}),
    ...(threadId(config) ? { ownerThreadId: threadId(config) } : {}),
    providerSessionId: null,
    steps: [],
    result: null,
    error: null,
    approvals: { approved: 0, denied: 0, mode: input.provider === "claude" ? "can-use-tool" : input.provider === "copilot" ? "runtime" : "sandbox" } satisfies AgentSessionApprovals,
    createdAt: Date.now(),
    updatedAt: Date.now(),
    adapter: null,
    chain: Promise.resolve(),
    turn: null,
    turnStarted: null,
    stopRequested: false,
  };

  try {
    const create = factoryOverride ?? DEFAULT_FACTORIES[input.provider];
    const options: AgentSessionCreateOptions = {
      provider: input.provider,
      cwd,
      task: input.task,
      ...(input.model ? { model: input.model } : {}),
      ...pickDefined(input, SESSION_OPTION_KEYS),
      onStep: (step) => noteStep(entry, config, step),
    };
    if (taskName) options.onStep(`▶ ${taskName}`);
    entry.adapter = await create(options);
    registry().set(entry.id, entry);
    beginTurn(entry, (session) => session.start());
    await Promise.resolve();
    return JSON.stringify(output(entry));
  } catch (error) {
    registry().delete(entry.id);
    try { await entry.adapter?.close(); } catch { /* startup failure cleanup is best effort */ }
    const message = errorMessage(error);
    if (/not installed/i.test(message) && /package/i.test(message)) return missingPackage(input.provider);
    return failure("SESSION_START_FAILED", message, { provider: input.provider, cwd });
  }
}

export async function sendAgentSession(
  input: { sessionId: string; prompt: string },
  config?: ToolConfig,
): Promise<string> {
  const entry = sessionFor(input.sessionId, config);
  if (!entry) return failure("SESSION_NOT_FOUND", `No active agent session "${input.sessionId}".`);
  if (entry.state === "closed") return failure("SESSION_CLOSED", `Agent session "${input.sessionId}" is closed.`);
  if (!entry.adapter) return failure("SESSION_NOT_STARTED", `Agent session "${input.sessionId}" has no adapter.`);

  if (entry.state === "running") {
    if (entry.turnStarted) await entry.turnStarted;
    const adapter = entry.adapter;
    if (entry.state === "running" && adapter) {
      try {
        await adapter.steer(input.prompt);
        noteStep(entry, config, `↪ steer: ${summarizePrompt(input.prompt)}`);
        return JSON.stringify({ ...output(entry), steered: true });
      } catch (error) {
        if (entry.state === "running") {
          return failure("STEER_FAILED", errorMessage(error), { session_id: entry.id, provider: entry.provider });
        }
      }
    }
  }

  beginTurn(entry, (adapter) => adapter.send(input.prompt));
  await Promise.resolve();
  return JSON.stringify(output(entry));
}

export async function stopAgentSession(sessionId: string, config?: ToolConfig): Promise<string> {
  const entry = sessionFor(sessionId, config);
  if (!entry) return failure("SESSION_NOT_FOUND", `No active agent session "${sessionId}".`);
  if (entry.state === "running" && entry.adapter && entry.turnStarted) await entry.turnStarted;
  if (entry.state !== "running" || !entry.adapter) return JSON.stringify({ ...output(entry), stopped: false });

  const adapter = entry.adapter;
  const turn = entry.turn;
  entry.stopRequested = true;
  entry.updatedAt = Date.now();
  try { await adapter.stop(); } catch { /* best effort; the turn settlement still returns control */ }
  let partial: AgentSessionTurnResult | null = null;
  let failureMessage: string | null = null;
  if (turn) {
    try {
      partial = await turn;
    } catch (error) {
      failureMessage = errorMessage(error);
    }
  }
  entry.stopRequested = false;
  entry.turn = null;
  entry.turnStarted = null;
  if (failureMessage) {
    entry.state = "error";
    entry.error = failureMessage;
    entry.updatedAt = Date.now();
    noteStep(entry, config, "✗ stop failed");
    return JSON.stringify({ ...output(entry), stopped: true });
  }
  entry.state = "ready";
  entry.error = null;
  if (partial) {
    if (partial.providerSessionId) entry.providerSessionId = partial.providerSessionId;
    entry.approvals = partial.approvals;
    if (partial.text) entry.result = partial.text;
  }
  noteStep(entry, config, "■ stopped");
  return JSON.stringify({ ...output(entry), stopped: true });
}

export function statusAgentSession(sessionId: string, config?: ToolConfig): string {
  const entry = sessionFor(sessionId, config);
  if (!entry) return failure("SESSION_NOT_FOUND", `No active agent session "${sessionId}".`);
  return JSON.stringify(output(entry));
}

export async function closeAgentSession(sessionId: string, config?: ToolConfig): Promise<string> {
  const entry = sessionFor(sessionId, config);
  if (!entry) return failure("SESSION_NOT_FOUND", `No active agent session "${sessionId}".`);
  if (entry.state === "running") {
    entry.stopRequested = true;
    if (entry.turnStarted) await entry.turnStarted;
    try { await entry.adapter?.stop(); } catch { /* best effort */ }
  }
  try { await entry.adapter?.close(); } catch { /* best effort; the local record still goes away */ }
  registry().delete(sessionId);
  return JSON.stringify({ ok: true, session_id: sessionId, state: "closed" });
}

export function listAgentSessions(config?: ToolConfig): string {
  const caller = threadId(config);
  const sessions = [...registry().values()]
    .filter((entry) => !entry.ownerThreadId || !caller || entry.ownerThreadId === caller)
    .map((entry) => ({
      session_id: entry.id,
      provider: entry.provider,
      state: entry.state,
      cwd: entry.cwd,
      model: entry.model ?? null,
      steps: entry.steps.length,
      updated_at: new Date(entry.updatedAt).toISOString(),
    }));
  return JSON.stringify({ ok: true, sessions });
}

export async function closeAllAgentSessions(): Promise<void> {
  const entries = [...registry().values()];
  registry().clear();
  await Promise.all(entries.map(async (entry) => {
    if (entry.state === "running") {
      if (entry.turnStarted) await entry.turnStarted;
      try { await entry.adapter?.stop(); } catch { /* best effort */ }
    }
    try { await entry.adapter?.close(); } catch { /* best effort */ }
  }));
}

const sessionSchema = z.strictObject({
  action: z.enum(["start", "send", "status", "close", "list", "stop"]),
  provider: z.enum(AGENT_SESSION_PROVIDERS).optional(),
  task: z.string().min(1).max(20_000).optional(),
  prompt: z.string().min(1).max(20_000).optional()
    .describe("For send: the follow-up message. While a turn is running it is delivered to that turn as steering."),
  session_id: z.string().min(1).max(120).optional(),
  cwd: z.string().min(1).max(2_000).optional(),
  model: z.string().min(1).max(200).optional(),
  task_name: z.string().min(1).max(200).optional().describe("Short human label for what this session is working on."),
  maxTurns: z.number().optional().describe("Turn ceiling where the provider supports one."),
  maxBudgetUsd: z.number().optional().describe("Spend ceiling in USD where the provider supports one."),
  mcpServers: z.array(z.string()).optional().describe("Names of configured MCP servers to expose to Claude and Copilot sessions. Codex loads its own MCP configuration from Codex settings."),
  sandboxMode: z.enum(["read-only", "workspace-write", "danger-full-access"]).optional().describe("Codex sandbox mode; defaults to workspace-write."),
  approvalPolicy: z.enum(["never", "on-request", "on-failure", "untrusted"]).optional().describe("Codex approval policy for tool use."),
  reasoningEffort: z.enum(["minimal", "low", "medium", "high"]).optional().describe("Codex reasoning effort."),
  networkAccess: z.boolean().optional().describe("Grant the Codex sandbox network access."),
  webSearch: z.boolean().optional().describe("Enable Codex's web search tool."),
});

export const agentSessionTool = tool(
  async (input, config?: ToolConfig) => {
    switch (input.action) {
      case "start":
        if (!input.provider) return failure("INVALID_INPUT", "provider is required for action='start'.");
        if (!input.task) return failure("INVALID_INPUT", "task is required for action='start'.");
        return startAgentSession({
          provider: input.provider,
          task: input.task,
          ...(input.cwd ? { cwd: input.cwd } : {}),
          ...(input.model ? { model: input.model } : {}),
          ...(input.task_name ? { taskName: input.task_name } : {}),
          ...pickDefined(input, SESSION_OPTION_KEYS),
        }, config);
      case "send":
        if (!input.session_id) return failure("INVALID_INPUT", "session_id is required for action='send'.");
        if (!input.prompt) return failure("INVALID_INPUT", "prompt is required for action='send'.");
        return sendAgentSession({ sessionId: input.session_id, prompt: input.prompt }, config);
      case "status":
        if (!input.session_id) return failure("INVALID_INPUT", "session_id is required for action='status'.");
        return statusAgentSession(input.session_id, config);
      case "stop":
        if (!input.session_id) return failure("INVALID_INPUT", "session_id is required for action='stop'.");
        return stopAgentSession(input.session_id, config);
      case "close":
        if (!input.session_id) return failure("INVALID_INPUT", "session_id is required for action='close'.");
        return closeAgentSession(input.session_id, config);
      case "list":
        return listAgentSessions(config);
    }
  },
  {
    name: "agent_session",
    description:
      "Talk to a local coding agent programmatically, without a terminal or TUI. Start a provider session (claude, codex, or copilot), steer it while it works, stop a turn, inspect progress, close it, or list active sessions. " +
      "Start and send return as soon as the turn is running; poll with action='status' for the result and to wait until state is ready or error. While state is 'running', action='send' delivers the prompt to the running agent as steering instead of failing busy (providers without native in-flight input redirect the current turn), and action='stop' halts the turn while keeping the session usable. " +
      "Requires the provider's optional agent runtime from Settings → Tools → Packages; a missing runtime returns DEPENDENCY_MISSING and leaves the existing *_delegate tools available. " +
      "Each session is scoped to the current thread and held in memory; close it when done. Under JARELA_TOOL_SAFETY=safe the tool refuses; under mostly_safe (default) and bypass, Claude and Copilot permission requests are approved once and recorded, matching the delegate tools, while Codex runs under its workspace-write sandbox and reports that mode. " +
      "Use this for multi-turn steering and review; use claude_delegate, codex_delegate, or copilot_delegate for one-shot or background jobs.",
    schema: sessionSchema,
  },
);

registerLangChainPackage({ category: "Agent", tools: { execute: [agentSessionTool] } });
