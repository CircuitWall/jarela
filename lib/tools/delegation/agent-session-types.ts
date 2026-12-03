// ADR-0137

export const AGENT_SESSION_PROVIDERS = ["claude", "codex", "copilot"] as const;
export type AgentSessionProvider = (typeof AGENT_SESSION_PROVIDERS)[number];

export type AgentSessionState = "running" | "ready" | "closed" | "error";

export interface AgentSessionApprovals {
  approved: number;
  denied: number;
  mode: "can-use-tool" | "sandbox" | "runtime";
}

export interface AgentSessionTurnResult {
  text: string;
  steps: string[];
  providerSessionId: string | null;
  usage?: Record<string, number>;
  approvals: AgentSessionApprovals;
}

export interface AgentSessionCreateOptions {
  provider: AgentSessionProvider;
  cwd: string;
  task: string;
  model?: string;
  maxTurns?: number;
  maxBudgetUsd?: number;
  /** Codex sandbox level; defaults to "workspace-write" when absent. */
  sandboxMode?: "read-only" | "workspace-write" | "danger-full-access";
  approvalPolicy?: "never" | "on-request" | "on-failure" | "untrusted";
  reasoningEffort?: "minimal" | "low" | "medium" | "high";
  /** Grant the Codex sandbox network access. */
  networkAccess?: boolean;
  webSearch?: boolean;
  /** Names of configured MCP servers to expose to the provider; absent means no injection. */
  mcpServers?: string[];
  onStep: (step: string) => void;
}

export interface AgentSessionAdapter {
  readonly sessionId: string | null;
  start(): Promise<AgentSessionTurnResult>;
  send(prompt: string): Promise<AgentSessionTurnResult>;
  steer(message: string): Promise<void>;
  stop(): Promise<void>;
  close(): Promise<void>;
}

export type AgentSessionAdapterFactory = (
  options: AgentSessionCreateOptions,
) => Promise<AgentSessionAdapter>;

export interface AgentSessionRecord {
  id: string;
  provider: AgentSessionProvider;
  state: AgentSessionState;
  cwd: string;
  model?: string;
  taskName?: string;
  ownerThreadId?: string;
  providerSessionId: string | null;
  steps: string[];
  result: string | null;
  error: string | null;
  approvals: AgentSessionApprovals;
  createdAt: number;
  updatedAt: number;
}

export const AGENT_SESSION_MAX_STEPS = 200;
export const AGENT_SESSION_MAX_SESSIONS = 8;

const MAX_STEP_CHARS = 240;

export function compactStepValue(value: unknown): string {
  if (typeof value === "string") return value.replace(/\s+/g, " ").trim();
  if (value === null || value === undefined) return "";
  try { return JSON.stringify(value).replace(/\s+/g, " "); } catch { return ""; }
}

export function capStep(text: string): string {
  return text.length > MAX_STEP_CHARS ? `${text.slice(0, MAX_STEP_CHARS - 3)}...` : text;
}
