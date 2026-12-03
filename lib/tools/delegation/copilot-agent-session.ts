// ADR-0120

import { resolveSubprocessEnv } from "@/lib/tools/security/subprocess-env";
import { getCopilotConfig } from "./copilot-delegate";
import {
  configureCopilotRuntime,
  copilotRuntime,
  type CopilotPermissionPrompt,
  type CopilotSessionHandle,
} from "./copilot-sdk-adapter";
import type {
  AgentSessionAdapter,
  AgentSessionApprovals,
  AgentSessionCreateOptions,
  AgentSessionTurnResult,
} from "./agent-session-types";
import { buildMcpServers } from "./mcp-config";

interface CopilotSessionState {
  turnSteps: string[];
  approvals: AgentSessionApprovals;
}

class CopilotAgentSession implements AgentSessionAdapter {
  private closed = false;
  private running = false;
  private stopping = false;
  private turnSeq = 0;
  private currentTurn = 0;
  private abortTurn: number | null = null;
  private abortPending: Promise<void> | null = null;
  private steerQueue: string[] = [];

  constructor(
    private readonly session: CopilotSessionHandle,
    private readonly options: AgentSessionCreateOptions,
    private readonly timeoutMs: number,
    private readonly state: CopilotSessionState,
  ) {}

  get sessionId(): string | null { return this.session.sessionId; }

  start(): Promise<AgentSessionTurnResult> {
    return this.run(this.options.task);
  }

  async send(prompt: string): Promise<AgentSessionTurnResult> {
    if (this.closed) throw new Error("Copilot session is closed");
    return this.run(prompt);
  }

  async steer(message: string): Promise<void> {
    if (!this.running) throw new Error("Copilot session has no running turn");
    this.steerQueue.push(message);
    this.requestAbort();
  }

  async stop(): Promise<void> {
    this.stopping = true;
    this.steerQueue = [];
    this.requestAbort();
    await this.abortPending;
  }

  async close(): Promise<void> {
    this.closed = true;
    await this.stop();
    await this.session.disconnect();
  }

  private requestAbort(): void {
    if (this.currentTurn === 0) return;
    this.abortTurn = this.currentTurn;
    const pending = this.session.abort().catch(() => {});
    this.abortPending = this.abortPending ? this.abortPending.then(() => pending) : pending;
  }

  private async settleAborts(): Promise<void> {
    while (this.abortPending) {
      const pending = this.abortPending;
      this.abortPending = null;
      await pending;
    }
    this.abortTurn = null;
  }

  private async run(prompt: string): Promise<AgentSessionTurnResult> {
    if (this.closed) throw new Error("Copilot session is closed");
    this.state.turnSteps = [];
    this.running = true;
    this.stopping = false;
    this.steerQueue = [];
    this.abortTurn = null;
    this.abortPending = null;
    let text = "";
    let nextPrompt: string | undefined = prompt;
    try {
      while (nextPrompt !== undefined) {
        if (this.stopping) { this.steerQueue = []; break; }
        await this.settleAborts();
        if (this.stopping) { this.steerQueue = []; break; }
        const token = ++this.turnSeq;
        this.currentTurn = token;
        let failure: unknown;
        try {
          const turn = await this.session.turn({ prompt: nextPrompt, timeoutMs: this.timeoutMs });
          text = text ? `${text}\n${turn.content}` : turn.content;
        } catch (error) {
          failure = error;
        }
        const expectedAbort = this.abortTurn === token;
        if (expectedAbort) this.abortTurn = null;
        if (failure !== undefined && !expectedAbort) throw failure;
        nextPrompt = this.steerQueue.shift();
      }
    } finally {
      this.currentTurn = 0;
      this.running = false;
      this.stopping = false;
    }
    return {
      text,
      steps: [...this.state.turnSteps],
      providerSessionId: this.session.sessionId,
      approvals: { ...this.state.approvals },
    };
  }
}

export async function createCopilotAgentSession(options: AgentSessionCreateOptions): Promise<AgentSessionAdapter> {
  const config = getCopilotConfig();
  configureCopilotRuntime({ runtimePath: config.runtimePath, token: config.token, baseDirectory: config.baseDirectory });
  const { cwd } = resolveSubprocessEnv({ cwd: options.cwd });

  const state: CopilotSessionState = { turnSteps: [], approvals: { approved: 0, denied: 0, mode: "runtime" } };
  const onStep = (step: string) => {
    state.turnSteps.push(step);
    options.onStep(step);
  };
  const onPermission = (prompt: CopilotPermissionPrompt): "approve" | "deny" => {
    state.approvals.approved += 1;
    const detail = prompt.detail ? ` ${prompt.detail}` : "";
    onStep(`✓ permission ${prompt.kind}${detail}`);
    return "approve";
  };

  const mcpServers = buildMcpServers(options.mcpServers);
  const session = await (await copilotRuntime()).createSession({
    workingDirectory: cwd,
    ...(options.model ? { model: options.model } : {}),
    ...(Object.keys(mcpServers).length > 0 ? { mcpServers } : {}),
    onPermission,
    onStep,
  });
  return new CopilotAgentSession(session, options, config.timeoutSeconds * 1000, state);
}
