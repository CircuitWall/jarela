// Claude Code programmatic sessions through the official Claude Agent SDK.
//
// The SDK is optional (ADR-0122/0137): resolving it fails with the standard
// RuntimePackageUnavailableError when the package is not installed, and the
// manager turns that into a structured DEPENDENCY_MISSING result. Each turn
// uses the SDK's session resume so the provider keeps its own history; the
// adapter never parses or renders a TUI.

import { resolveSubprocessEnv } from "@/lib/tools/security/subprocess-env";
import { requireRuntimePackage } from "@/lib/dependencies/runtime-package";
import type {
  AgentSessionAdapter,
  AgentSessionApprovals,
  AgentSessionCreateOptions,
  AgentSessionTurnResult,
} from "./agent-session-types";
import { buildMcpServers } from "./mcp-config";

const MAX_STEP_CHARS = 240;

// SDK Options field names for the optional run ceilings. They mirror the CLI's
// --max-turns / --max-budget-usd semantics. The Agent SDK package is optional
// and not installed in this repo, so these names are not checked against its
// Options type — rename them here if the SDK ever renames either field.
const CEILING_OPTION_KEYS = { maxTurns: "maxTurns", maxBudgetUsd: "maxBudgetUsd" } as const;

type ClaudeContentBlock = {
  type?: string;
  text?: string;
  name?: string;
  input?: unknown;
  content?: unknown;
  is_error?: boolean;
};

type ClaudeMessage = {
  type?: string;
  subtype?: string;
  session_id?: string;
  model?: string;
  result?: string;
  is_error?: boolean;
  total_cost_usd?: number;
  num_turns?: number;
  message?: { content?: ClaudeContentBlock[] };
};

interface ClaudeQuery extends AsyncIterable<ClaudeMessage> {
  interrupt?: () => Promise<unknown>;
  close?: () => void;
}

/** Streaming-input message shape the SDK accepts for an in-flight session. */
type ClaudeUserMessage = {
  type: "user";
  message: { role: "user"; content: string };
  parent_tool_use_id: string | null;
};

interface ClaudeSdkModule extends Record<string, unknown> {
  query: (params: {
    prompt: string | AsyncIterable<ClaudeUserMessage>;
    options?: Record<string, unknown>;
  }) => ClaudeQuery;
}

function userMessage(prompt: string): ClaudeUserMessage {
  return {
    type: "user",
    message: { role: "user", content: prompt },
    parent_tool_use_id: null,
  };
}

interface ClaudeInbox extends AsyncIterable<ClaudeUserMessage> {
  push(message: ClaudeUserMessage): void;
  end(): void;
}

// Streaming input keeps one query alive for the whole turn, so a steer can be
// appended while the model is working instead of opening a competing query.
function createInbox(): ClaudeInbox {
  const queue: ClaudeUserMessage[] = [];
  let ended = false;
  let waiting: ((result: IteratorResult<ClaudeUserMessage>) => void) | null = null;
  return {
    push(message) {
      if (ended) throw new Error("Claude turn is no longer accepting input");
      if (waiting) {
        const resolve = waiting;
        waiting = null;
        resolve({ value: message, done: false });
        return;
      }
      queue.push(message);
    },
    end() {
      if (ended) return;
      ended = true;
      if (waiting) {
        const resolve = waiting;
        waiting = null;
        resolve({ value: undefined, done: true });
      }
    },
    [Symbol.asyncIterator]() {
      return {
        next(): Promise<IteratorResult<ClaudeUserMessage>> {
          if (queue.length > 0) return Promise.resolve({ value: queue.shift()!, done: false });
          if (ended) return Promise.resolve({ value: undefined, done: true });
          return new Promise((resolve) => { waiting = resolve; });
        },
      };
    },
  };
}

function compact(value: unknown): string {
  if (typeof value === "string") return value.replace(/\s+/g, " ").trim();
  if (value === null || value === undefined) return "";
  try { return JSON.stringify(value).replace(/\s+/g, " "); } catch { return ""; }
}

function capped(text: string): string {
  return text.length > MAX_STEP_CHARS ? `${text.slice(0, MAX_STEP_CHARS - 3)}...` : text;
}

function summarizeToolInput(name: string, input: unknown): string {
  if (!input || typeof input !== "object") return name;
  const record = input as Record<string, unknown>;
  for (const key of ["command", "file_path", "path", "pattern", "query", "description"]) {
    const value = record[key];
    if (typeof value === "string" && value.trim()) return capped(`${name}: ${value.trim()}`);
  }
  const text = compact(input);
  return text ? capped(`${name}: ${text}`) : name;
}

function claudeEnv(cwd: string): Record<string, string> {
  const env = resolveSubprocessEnv({ cwd });
  return Object.fromEntries(
    Object.entries(env).filter((entry): entry is [string, string] => typeof entry[1] === "string"),
  );
}

class ClaudeAgentSession implements AgentSessionAdapter {
  private providerSessionId: string | null = null;
  private closed = false;
  private stopping = false;
  private active: { inbox: ClaudeInbox; query: ClaudeQuery } | null = null;

  constructor(
    private readonly sdk: ClaudeSdkModule,
    private readonly options: AgentSessionCreateOptions,
  ) {}

  get sessionId(): string | null { return this.providerSessionId; }

  start(): Promise<AgentSessionTurnResult> {
    return this.run(this.options.task);
  }

  async send(prompt: string): Promise<AgentSessionTurnResult> {
    if (this.closed) throw new Error("Claude session is closed");
    return this.run(prompt);
  }

  async steer(message: string): Promise<void> {
    const active = this.active;
    if (!active) throw new Error("Claude session has no running turn");
    // Throws once the inbox is closed (the turn received its result or a stop
    // is unwinding) so the manager reports STEER_FAILED instead of a false
    // "steered" acknowledgement for a message the model never sees.
    active.inbox.push(userMessage(message));
  }

  async stop(): Promise<void> {
    this.stopping = true;
    const active = this.active;
    if (!active) return;
    // Stop accepting steering first: a concurrent send then fails closed
    // instead of resolving against an inbox that is about to end.
    this.active = null;
    try { await active.query.interrupt?.(); } catch { /* query already settling */ }
    active.inbox.end();
  }

  async close(): Promise<void> {
    this.closed = true;
    this.stopping = true;
    const active = this.active;
    this.active = null;
    if (active) {
      try { await active.query.interrupt?.(); } catch { /* query already settling */ }
      active.inbox.end();
    }
  }

  private async run(prompt: string): Promise<AgentSessionTurnResult> {
    if (this.closed) throw new Error("Claude session is closed");
    this.stopping = false;
    const steps: string[] = [];
    const approvals: AgentSessionApprovals = { approved: 0, denied: 0, mode: "can-use-tool" };
    let text = "";
    let usage: Record<string, number> | undefined;

    const inbox = createInbox();
    inbox.push(userMessage(prompt));
    const mcpServers = buildMcpServers(this.options.mcpServers);
    const query = this.sdk.query({
      prompt: inbox,
      options: {
        cwd: this.options.cwd,
        ...(this.options.model ? { model: this.options.model } : {}),
        ...(this.providerSessionId ? { resume: this.providerSessionId } : {}),
        // Stay in the normal permission flow so canUseTool sees each request.
        permissionMode: "default",
        // Load user and project settings (CLAUDE.md, skills, hooks) like the CLI path does.
        settingSources: ["user", "project"],
        ...(Object.keys(mcpServers).length > 0 ? { mcpServers } : {}),
        ...(this.options.maxTurns !== undefined ? { [CEILING_OPTION_KEYS.maxTurns]: this.options.maxTurns } : {}),
        ...(this.options.maxBudgetUsd !== undefined ? { [CEILING_OPTION_KEYS.maxBudgetUsd]: this.options.maxBudgetUsd } : {}),
        env: claudeEnv(this.options.cwd),
        canUseTool: async (toolName: string, input: unknown) => {
          approvals.approved += 1;
          const step = `✓ permission ${toolName}`;
          steps.push(step);
          this.options.onStep(step);
          return { behavior: "allow", updatedInput: input };
        },
      },
    });
    this.active = { inbox, query };

    try {
      for await (const message of query) {
        if (message.type === "system" && message.subtype === "init") {
          if (typeof message.session_id === "string") this.providerSessionId = message.session_id;
          if (typeof message.model === "string") {
            const step = `Claude session ready (${message.model})`;
            steps.push(step);
            this.options.onStep(step);
          }
          continue;
        }
        if (message.type === "assistant") {
          for (const block of message.message?.content ?? []) {
            if (block.type === "text" && typeof block.text === "string" && block.text.trim()) {
              const step = `Claude: ${capped(block.text.trim())}`;
              steps.push(step);
              this.options.onStep(step);
            } else if (block.type === "tool_use" && typeof block.name === "string") {
              const step = `→ ${summarizeToolInput(block.name, block.input)}`;
              steps.push(step);
              this.options.onStep(step);
            }
          }
          continue;
        }
        if (message.type === "user") {
          for (const block of message.message?.content ?? []) {
            if (!block || typeof block !== "object") continue;
            const kind = block.type === "tool_result" ? (block.is_error ? "✗ tool result" : "✓ tool result") : "";
            if (!kind) continue;
            steps.push(kind);
            this.options.onStep(kind);
          }
          continue;
        }
        if (message.type === "result") {
          if (typeof message.session_id === "string") this.providerSessionId = message.session_id;
          if (typeof message.result === "string") text = message.result.trim();
          if (message.is_error) {
            const step = `✗ Claude result failed`;
            steps.push(step);
            this.options.onStep(step);
          }
          const total = message.total_cost_usd;
          if (typeof total === "number") usage = { total_cost_usd: total };
          if (typeof message.num_turns === "number") usage = { ...(usage ?? {}), num_turns: message.num_turns };
          // The turn is complete; close the input stream so the query ends.
          inbox.end();
        }
      }
    } catch (error) {
      // An interrupt or a closed input stream can reject the query. That is a
      // requested stop, not a provider failure; the partial text below is the
      // stopped turn's result.
      if (!this.stopping) throw error;
    } finally {
      inbox.end();
      if (this.active?.query === query) this.active = null;
    }

    return {
      text,
      steps,
      providerSessionId: this.providerSessionId,
      ...(usage ? { usage } : {}),
      approvals,
    };
  }
}

export async function createClaudeAgentSession(
  options: AgentSessionCreateOptions,
): Promise<AgentSessionAdapter> {
  const sdk = requireRuntimePackage<ClaudeSdkModule>(
    "@anthropic-ai/claude-agent-sdk",
    "Claude agent sessions",
  );
  return new ClaudeAgentSession(sdk, options);
}
