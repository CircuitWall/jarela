// Codex programmatic sessions through the official @openai/codex-sdk.
//
// The SDK wraps the local Codex CLI and exchanges JSONL events. Each Jarela
// session owns one Codex thread and reuses it for follow-up turns. Codex's SDK
// exposes sandbox/approval configuration rather than a live permission
// callback, so the record reports the configured sandbox rather than inventing
// per-request approvals.

import { requireRuntimePackage } from "@/lib/dependencies/runtime-package";
import { resolveSubprocessEnv } from "@/lib/tools/security/subprocess-env";
import { getCodexConfig } from "./codex-delegate";
import type {
  AgentSessionAdapter,
  AgentSessionCreateOptions,
  AgentSessionTurnResult,
} from "./agent-session-types";

const MAX_STEP_CHARS = 240;

type CodexItem = {
  type?: string;
  text?: string;
  command?: string | string[];
  status?: string;
  error?: { message?: string } | string;
};

type CodexEvent = {
  type?: string;
  thread_id?: string;
  item?: CodexItem;
  error?: { message?: string } | string;
  usage?: Record<string, number>;
};

interface CodexThread {
  id: string;
  runStreamed(prompt: string, options?: { signal?: AbortSignal }): Promise<AsyncIterable<CodexEvent>>;
}

interface CodexClient {
  startThread(options?: Record<string, unknown>): CodexThread;
  resumeThread(threadId: string, options?: Record<string, unknown>): CodexThread;
}

interface CodexSdkModule extends Record<string, unknown> {
  Codex: new (options?: Record<string, unknown>) => CodexClient;
}

function capped(value: unknown): string {
  const text = typeof value === "string" ? value : JSON.stringify(value);
  const compact = (text ?? "").replace(/\s+/g, " ").trim();
  return compact.length > MAX_STEP_CHARS ? `${compact.slice(0, MAX_STEP_CHARS - 3)}...` : compact;
}

function codexEnv(cwd: string): Record<string, string> {
  const env = resolveSubprocessEnv({ cwd });
  const extra = getCodexConfig().env;
  const merged: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (typeof value === "string") merged[key] = value;
  }
  return { ...merged, ...extra };
}

function itemStep(item: CodexItem): string | null {
  switch (item.type) {
    case "agent_message":
      return item.text ? `Codex: ${capped(item.text)}` : null;
    case "reasoning":
      return "Codex: reasoning";
    case "command_execution": {
      const command = Array.isArray(item.command) ? item.command.join(" ") : item.command;
      return command ? `→ ${capped(command)}` : "→ command";
    }
    case "file_change":
      return "→ file change";
    case "mcp_tool_call":
      return "→ MCP tool call";
    case "web_search":
      return "→ web search";
    case "todo_list":
      return "Codex: todo list updated";
    case "error":
      return `✗ ${capped(item.error ?? "Codex error")}`;
    default:
      return null;
  }
}

class CodexAgentSession implements AgentSessionAdapter {
  private thread: CodexThread | null = null;
  private closed = false;
  private running = false;
  private stopping = false;
  private controller: AbortController | null = null;
  /** Messages steered into the running turn; drained at the next turn boundary. */
  private steerQueue: string[] = [];

  constructor(
    private readonly client: CodexClient,
    private readonly options: AgentSessionCreateOptions,
  ) {}

  get sessionId(): string | null { return this.thread?.id ?? null; }

  start(): Promise<AgentSessionTurnResult> {
    this.thread = this.client.startThread(this.threadOptions());
    return this.run(this.options.task);
  }

  async send(prompt: string): Promise<AgentSessionTurnResult> {
    if (this.closed || !this.thread) throw new Error("Codex session is not started");
    return this.run(prompt);
  }

  async steer(message: string): Promise<void> {
    if (!this.running) throw new Error("Codex session has no running turn");
    this.steerQueue.push(message);
    // The Codex SDK has no in-flight input channel: redirect the current turn
    // by aborting it, then continue the same thread with the steered message.
    this.controller?.abort();
  }

  async stop(): Promise<void> {
    this.stopping = true;
    this.steerQueue = [];
    this.controller?.abort();
  }

  async close(): Promise<void> {
    this.closed = true;
    this.stopping = true;
    this.steerQueue = [];
    this.controller?.abort();
    this.thread = null;
  }

  private threadOptions(): Record<string, unknown> {
    // The mapped SDK ThreadOptions names below (approvalPolicy,
    // modelReasoningEffort, networkAccessEnabled, webSearchEnabled) are not
    // verified against the uninstalled @openai/codex-sdk types.
    return {
      workingDirectory: this.options.cwd,
      ...(this.options.model ? { model: this.options.model } : {}),
      sandboxMode: this.options.sandboxMode ?? "workspace-write",
      ...(this.options.approvalPolicy !== undefined ? { approvalPolicy: this.options.approvalPolicy } : {}),
      ...(this.options.reasoningEffort !== undefined ? { modelReasoningEffort: this.options.reasoningEffort } : {}),
      ...(this.options.networkAccess !== undefined ? { networkAccessEnabled: this.options.networkAccess } : {}),
      ...(this.options.webSearch !== undefined ? { webSearchEnabled: this.options.webSearch } : {}),
      skipGitRepoCheck: true,
    };
  }

  private async run(prompt: string): Promise<AgentSessionTurnResult> {
    const thread = this.thread;
    if (!thread) throw new Error("Codex session is not started");
    const steps: string[] = [];
    let text = "";
    let usage: Record<string, number> | undefined;
    const step = (value: string) => {
      steps.push(value);
      this.options.onStep(value);
    };
    this.running = true;
    this.stopping = false;
    // A steer queued after a stop's clear must not survive into this run.
    this.steerQueue = [];
    let nextPrompt: string | undefined = prompt;
    try {
      while (nextPrompt !== undefined) {
        const controller = new AbortController();
        this.controller = controller;
        let stream: AsyncIterable<CodexEvent>;
        try {
          stream = await thread.runStreamed(nextPrompt, { signal: controller.signal });
        } catch (error) {
          if (!controller.signal.aborted) throw error;
          // A steer aborts the current provider turn; continue the same
          // thread with the queued message instead of dropping it.
          if (this.stopping) { this.steerQueue = []; break; }
          nextPrompt = this.steerQueue.shift();
          continue;
        }
        try {
          for await (const event of stream) {
            if (event.type === "thread.started" && typeof event.thread_id === "string") {
              // The SDK already knows the thread; keep the id for status consumers.
              step(`Codex thread ${event.thread_id.slice(0, 8)}`);
            } else if (event.type === "turn.started") {
              step("Codex turn started");
            } else if (event.type === "item.completed" && event.item) {
              const item = itemStep(event.item);
              if (item) step(item);
              if (event.item.type === "agent_message" && event.item.text) {
                const content = event.item.text.trim();
                text = text ? `${text}\n${content}` : content;
              }
            } else if (event.type === "turn.completed") {
              if (event.usage) usage = event.usage;
              step("Codex turn completed");
            } else if (event.type === "turn.failed") {
              throw new Error(capped(event.error ?? "Codex turn failed"));
            }
          }
        } catch (error) {
          // A stop/steer abort ends this provider turn with its partial state.
          if (!controller.signal.aborted) throw error;
        } finally {
          if (this.controller === controller) this.controller = null;
        }
        if (this.stopping) { this.steerQueue = []; break; }
        nextPrompt = this.steerQueue.shift();
      }
    } finally {
      this.controller = null;
      this.running = false;
    }
    return {
      text,
      steps,
      providerSessionId: thread.id,
      ...(usage ? { usage } : {}),
      approvals: { approved: 0, denied: 0, mode: "sandbox" },
    };
  }
}

export async function createCodexAgentSession(
  options: AgentSessionCreateOptions,
): Promise<AgentSessionAdapter> {
  const sdk = requireRuntimePackage<CodexSdkModule>(
    "@openai/codex-sdk",
    "Codex agent sessions",
  );
  const client = new sdk.Codex({ env: codexEnv(options.cwd) });
  return new CodexAgentSession(client, options);
}
