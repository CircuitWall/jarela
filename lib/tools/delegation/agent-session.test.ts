import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  _setAgentSessionAdapterFactoryForTests,
  agentSessionTool,
  closeAgentSession,
  closeAllAgentSessions,
  listAgentSessions,
  sendAgentSession,
  startAgentSession,
  statusAgentSession,
  stopAgentSession,
} from "./agent-session";
import type {
  AgentSessionAdapter,
  AgentSessionCreateOptions,
  AgentSessionProvider,
  AgentSessionTurnResult,
} from "./agent-session-types";
import { _clearRuntimePackageTestOverrides, _setRuntimePackageForTests } from "@/lib/dependencies/runtime-package";
import { registeredCapability, registeredCategory } from "@/lib/tools/runtime/registry";
import type { ToolConfig } from "../filesystem/workspace-context";

const thread = (id: string): ToolConfig => ({ configurable: { thread_id: id } }) as unknown as ToolConfig;

function result(provider: AgentSessionProvider, text: string, steps: string[]): AgentSessionTurnResult {
  return {
    text,
    steps,
    providerSessionId: `${provider}-native`,
    approvals: { approved: 0, denied: 0, mode: provider === "claude" ? "can-use-tool" : provider === "copilot" ? "runtime" : "sandbox" },
  };
}

function fakeAdapter(provider: AgentSessionProvider, options: AgentSessionCreateOptions): AgentSessionAdapter {
  let closed = false;
  return {
    get sessionId() { return `${provider}-native`; },
    async start() {
      options.onStep(`${provider} started`);
      return result(provider, `${provider} started`, [`${provider} started`]);
    },
    async send(prompt) {
      if (closed) throw new Error("closed");
      options.onStep(`${provider} received: ${prompt}`);
      return result(provider, `${provider}: ${prompt}`, [`${provider} received: ${prompt}`]);
    },
    async steer(prompt) {
      if (closed) throw new Error("closed");
      options.onStep(`${provider} steer: ${prompt}`);
    },
    async stop() {
      options.onStep(`${provider} stopped`);
    },
    async close() { closed = true; },
  };
}

async function waitForStatus(
  id: string,
  done: (status: Record<string, unknown>) => boolean,
): Promise<Record<string, unknown>> {
  let last: Record<string, unknown> = {};
  for (let i = 0; i < 200; i += 1) {
    last = JSON.parse(statusAgentSession(id, thread("t1")));
    if (done(last)) return last;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  return last;
}

beforeEach(() => {
  _setAgentSessionAdapterFactoryForTests(async (options) => fakeAdapter(options.provider, options));
  for (const name of ["@anthropic-ai/claude-agent-sdk", "@openai/codex-sdk", "@microsoft/copilot-sdk"]) {
    _setRuntimePackageForTests(name, {});
  }
});

afterEach(async () => {
  await closeAllAgentSessions();
  _setAgentSessionAdapterFactoryForTests(null);
  _clearRuntimePackageTestOverrides();
  delete process.env.JARELA_TOOL_SAFETY;
});

describe("agent_session lifecycle", () => {
  it("starts, sends, reports, lists and closes a session", async () => {
    const started = JSON.parse(await startAgentSession({ provider: "claude", task: "first", cwd: process.cwd() }, thread("t1")));
    expect(started).toMatchObject({ ok: true, provider: "claude", state: "running", result: null });
    const id = started.session_id as string;

    const ready = await waitForStatus(id, (status) => status.state === "ready");
    expect(ready).toMatchObject({
      ok: true,
      provider: "claude",
      state: "ready",
      result: "claude started",
      provider_session_id: "claude-native",
    });

    const sent = JSON.parse(await sendAgentSession({ sessionId: id, prompt: "second" }, thread("t1")));
    expect(sent.state).toBe("running");
    const sentReady = await waitForStatus(id, (status) => status.state === "ready");
    expect(sentReady.result).toBe("claude: second");
    expect(sentReady.steps).toEqual(expect.arrayContaining(["claude started", "claude received: second"]));

    expect(JSON.parse(listAgentSessions(thread("t1"))).sessions).toHaveLength(1);

    const closed = JSON.parse(await closeAgentSession(id, thread("t1")));
    expect(closed).toMatchObject({ ok: true, state: "closed" });
    expect(JSON.parse(statusAgentSession(id, thread("t1"))).code).toBe("SESSION_NOT_FOUND");
  });

  it("passes the turn and cost ceilings through to the adapter options", async () => {
    const captured: AgentSessionCreateOptions[] = [];
    _setAgentSessionAdapterFactoryForTests(async (options) => {
      captured.push(options);
      return fakeAdapter(options.provider, options);
    });
    await startAgentSession({
      provider: "claude",
      task: "bounded",
      cwd: process.cwd(),
      maxTurns: 4,
      maxBudgetUsd: 3.25,
    }, thread("t1"));
    expect(captured[0]?.maxTurns).toBe(4);
    expect(captured[0]?.maxBudgetUsd).toBe(3.25);
  });

  it("omits the ceilings from the adapter options when they are not supplied", async () => {
    const captured: AgentSessionCreateOptions[] = [];
    _setAgentSessionAdapterFactoryForTests(async (options) => {
      captured.push(options);
      return fakeAdapter(options.provider, options);
    });
    await startAgentSession({ provider: "claude", task: "plain", cwd: process.cwd() }, thread("t1"));
    expect(captured[0]).toBeDefined();
    expect(captured[0]).not.toHaveProperty("maxTurns");
    expect(captured[0]).not.toHaveProperty("maxBudgetUsd");
  });

  it("passes provider control options through to the adapter options", async () => {
    const captured: AgentSessionCreateOptions[] = [];
    _setAgentSessionAdapterFactoryForTests(async (options) => {
      captured.push(options);
      return fakeAdapter(options.provider, options);
    });
    await startAgentSession({
      provider: "codex",
      task: "controls",
      cwd: process.cwd(),
      sandboxMode: "read-only",
      approvalPolicy: "on-request",
      reasoningEffort: "low",
      networkAccess: true,
      webSearch: false,
    }, thread("t1"));
    expect(captured[0]).toMatchObject({
      sandboxMode: "read-only",
      approvalPolicy: "on-request",
      reasoningEffort: "low",
      networkAccess: true,
      webSearch: false,
    });
  });

  it("labels the session with taskName and emits it as the first step", async () => {
    const started = JSON.parse(await startAgentSession({
      provider: "claude",
      task: "fix",
      cwd: process.cwd(),
      taskName: "Fix provider tool clamp",
    }, thread("t1")));
    expect(started.task_name).toBe("Fix provider tool clamp");
    expect((started.steps as string[])[0]).toBe("▶ Fix provider tool clamp");
  });

  it("leaves task_name null when no label is supplied", async () => {
    const started = JSON.parse(await startAgentSession({ provider: "claude", task: "plain", cwd: process.cwd() }, thread("t1")));
    const ready = await waitForStatus(started.session_id as string, (status) => status.state === "ready");
    expect(ready.task_name).toBeNull();
    expect((ready.steps as string[])[0]).toBe("claude started");
  });

  it("passes MCP server names through to the adapter options", async () => {
    const captured: AgentSessionCreateOptions[] = [];
    _setAgentSessionAdapterFactoryForTests(async (options) => {
      captured.push(options);
      return fakeAdapter(options.provider, options);
    });
    await startAgentSession({
      provider: "claude",
      task: "mcp",
      cwd: process.cwd(),
      mcpServers: ["docs", "repo"],
    }, thread("t1"));
    expect(captured[0]?.mcpServers).toEqual(["docs", "repo"]);

    await startAgentSession({ provider: "claude", task: "plain", cwd: process.cwd() }, thread("t1"));
    expect(captured[1]).not.toHaveProperty("mcpServers");
  });

  it("scopes sessions to the owning thread", async () => {
    const started = JSON.parse(await startAgentSession({ provider: "codex", task: "first", cwd: process.cwd() }, thread("owner")));
    const id = started.session_id as string;
    expect(JSON.parse(statusAgentSession(id, thread("other"))).code).toBe("SESSION_NOT_FOUND");
    expect(JSON.parse(listAgentSessions(thread("other"))).sessions).toEqual([]);
    expect(JSON.parse(listAgentSessions(thread("owner"))).sessions).toHaveLength(1);
  });

  it("caps concurrent sessions", async () => {
    for (let i = 0; i < 8; i += 1) {
      const started = JSON.parse(await startAgentSession({ provider: "claude", task: `task ${i}`, cwd: process.cwd() }, thread("t1")));
      expect(started.ok).toBe(true);
    }
    const overflow = JSON.parse(await startAgentSession({ provider: "claude", task: "nine", cwd: process.cwd() }, thread("t1")));
    expect(overflow.code).toBe("SESSION_LIMIT");
  });

  it("refuses to start under the safe tier", async () => {
    process.env.JARELA_TOOL_SAFETY = "safe";
    const refused = JSON.parse(await startAgentSession({ provider: "claude", task: "first", cwd: process.cwd() }));
    expect(refused.code).toBe("SAFETY_BLOCKED");
  });

  it("records a failed turn and exposes it through status", async () => {
    _setAgentSessionAdapterFactoryForTests(async (options) => {
      const base = fakeAdapter(options.provider, options);
      return {
        ...base,
        async send() { throw new Error("provider exploded"); },
      };
    });
    const started = JSON.parse(await startAgentSession({ provider: "claude", task: "first", cwd: process.cwd() }, thread("t1")));
    const id = started.session_id as string;
    await waitForStatus(id, (status) => status.state === "ready");
    const sent = JSON.parse(await sendAgentSession({ sessionId: id, prompt: "second" }, thread("t1")));
    expect(sent.state).toBe("running");
    const failed = await waitForStatus(id, (status) => status.state === "error");
    expect(failed).toMatchObject({ ok: true, state: "error", error: "provider exploded" });
  });

  it("returns control while a turn is still running", async () => {
    const gate = Promise.withResolvers<void>();
    let finished = false;
    _setAgentSessionAdapterFactoryForTests(async (options) => {
      const base = fakeAdapter(options.provider, options);
      return {
        ...base,
        async start() {
          const turn = await base.start();
          await gate.promise;
          finished = true;
          return { ...turn, text: "slow done" };
        },
      };
    });

    const started = JSON.parse(await startAgentSession({ provider: "claude", task: "slow", cwd: process.cwd() }, thread("t1")));
    expect(started.state).toBe("running");
    expect(started.result).toBeNull();
    expect(finished).toBe(false);

    gate.resolve();
    const ready = await waitForStatus(started.session_id as string, (status) => status.state === "ready");
    expect(ready.result).toBe("slow done");
  });

  it("delivers a follow-up message to the running adapter instead of failing busy", async () => {
    const gate = Promise.withResolvers<void>();
    const steered: string[] = [];
    _setAgentSessionAdapterFactoryForTests(async () => ({
      get sessionId() { return "claude-native"; },
      async start() {
        await gate.promise;
        return {
          text: `steered:${steered.join(",")}`,
          steps: ["started"],
          providerSessionId: "claude-native",
          approvals: { approved: 0, denied: 0, mode: "can-use-tool" as const },
        };
      },
      async send() { throw new Error("send must not run while a turn is active"); },
      async steer(prompt: string) { steered.push(prompt); },
      async stop() {},
      async close() {},
    }));

    const started = JSON.parse(await startAgentSession({ provider: "claude", task: "long", cwd: process.cwd() }, thread("t1")));
    const ack = JSON.parse(await sendAgentSession({
      sessionId: started.session_id as string,
      prompt: "not that file",
    }, thread("t1")));
    expect(ack).toMatchObject({ ok: true, state: "running", steered: true });
    // The previous turn's answer must not be presented as this turn's state.
    expect(ack.result).toBeNull();
    expect(steered).toEqual(["not that file"]);
    expect((ack.steps as string[]).at(-1)).toBe("↪ steer: not that file");

    gate.resolve();
    const ready = await waitForStatus(started.session_id as string, (status) => status.state === "ready");
    expect(ready.result).toBe("steered:not that file");
  });

  it("lets a same-message send steer the turn another send started", async () => {
    const gate = Promise.withResolvers<void>();
    const sent: string[] = [];
    const steered: string[] = [];
    _setAgentSessionAdapterFactoryForTests(async () => ({
      get sessionId() { return "claude-native"; },
      async start() {
        return {
          text: "started",
          steps: [],
          providerSessionId: "claude-native",
          approvals: { approved: 0, denied: 0, mode: "can-use-tool" as const },
        };
      },
      async send(prompt: string) {
        sent.push(prompt);
        await gate.promise;
        return {
          text: `send:${prompt}`,
          steps: [],
          providerSessionId: "claude-native",
          approvals: { approved: 0, denied: 0, mode: "can-use-tool" as const },
        };
      },
      async steer(prompt: string) { steered.push(prompt); },
      async stop() { gate.resolve(); },
      async close() {},
    }));

    const started = JSON.parse(await startAgentSession({ provider: "claude", task: "first", cwd: process.cwd() }, thread("t1")));
    const id = started.session_id as string;
    await waitForStatus(id, (status) => status.state === "ready");

    // ToolNode dispatches one assistant message's tool calls through
    // Promise.all, so both sends enter before the detached turn's microtask.
    const [first, second] = await Promise.all([
      sendAgentSession({ sessionId: id, prompt: "run tests" }, thread("t1")),
      sendAgentSession({ sessionId: id, prompt: "use src/b.ts" }, thread("t1")),
    ]);
    expect(JSON.parse(first)).toMatchObject({ state: "running" });
    expect(JSON.parse(second)).toMatchObject({ steered: true });
    expect(sent).toEqual(["run tests"]);
    expect(steered).toEqual(["use src/b.ts"]);

    gate.resolve();
    const ready = await waitForStatus(id, (status) => status.state === "ready");
    expect(ready.result).toBe("send:run tests");
  });

  it("stops a turn that a same-message send just started", async () => {
    const gate = Promise.withResolvers<void>();
    const calls: string[] = [];
    _setAgentSessionAdapterFactoryForTests(async () => ({
      get sessionId() { return "claude-native"; },
      async start() {
        return {
          text: "started",
          steps: [],
          providerSessionId: "claude-native",
          approvals: { approved: 0, denied: 0, mode: "can-use-tool" as const },
        };
      },
      async send(prompt: string) {
        calls.push(`send:${prompt}`);
        await gate.promise;
        return {
          text: "partial",
          steps: [],
          providerSessionId: "claude-native",
          approvals: { approved: 0, denied: 0, mode: "can-use-tool" as const },
        };
      },
      async steer() {},
      async stop() {
        calls.push("stop");
        gate.resolve();
      },
      async close() {},
    }));

    const started = JSON.parse(await startAgentSession({ provider: "claude", task: "first", cwd: process.cwd() }, thread("t1")));
    const id = started.session_id as string;
    await waitForStatus(id, (status) => status.state === "ready");

    const [sent, stopped] = await Promise.all([
      sendAgentSession({ sessionId: id, prompt: "long task" }, thread("t1")),
      stopAgentSession(id, thread("t1")),
    ]);
    expect(JSON.parse(sent).state).toBe("running");
    expect(JSON.parse(stopped)).toMatchObject({ state: "ready", stopped: true, result: "partial" });
    // The stop must wait for the detached run, then actually stop it.
    expect(calls).toEqual(["send:long task", "stop"]);
  });

  it("records a provider failure that surfaces during a stop", async () => {
    const gate = Promise.withResolvers<void>();
    _setAgentSessionAdapterFactoryForTests(async () => ({
      get sessionId() { return "claude-native"; },
      async start() {
        return {
          text: "started",
          steps: [],
          providerSessionId: "claude-native",
          approvals: { approved: 0, denied: 0, mode: "can-use-tool" as const },
        };
      },
      async send() {
        await gate.promise;
        throw new Error("provider exited 1");
      },
      async steer() {},
      async stop() { gate.resolve(); },
      async close() {},
    }));

    const started = JSON.parse(await startAgentSession({ provider: "claude", task: "first", cwd: process.cwd() }, thread("t1")));
    const id = started.session_id as string;
    await waitForStatus(id, (status) => status.state === "ready");
    await sendAgentSession({ sessionId: id, prompt: "long task" }, thread("t1"));

    const stopped = JSON.parse(await stopAgentSession(id, thread("t1")));
    expect(stopped).toMatchObject({ state: "error", error: "provider exited 1", stopped: true });
    // The previous turn's text is not presented as this turn's outcome.
    expect(stopped.result).toBeNull();
  });

  it("stops a running turn through the adapter hook and keeps the session usable", async () => {
    const gate = Promise.withResolvers<void>();
    const calls: string[] = [];
    _setAgentSessionAdapterFactoryForTests(async () => ({
      get sessionId() { return "claude-native"; },
      async start() {
        calls.push("start");
        await gate.promise;
        return {
          text: "partial result",
          steps: ["started"],
          providerSessionId: "claude-native",
          approvals: { approved: 0, denied: 0, mode: "can-use-tool" as const },
        };
      },
      async send(prompt: string) {
        calls.push(`send:${prompt}`);
        return {
          text: `second:${prompt}`,
          steps: [],
          providerSessionId: "claude-native",
          approvals: { approved: 0, denied: 0, mode: "can-use-tool" as const },
        };
      },
      async steer() {},
      async stop() {
        calls.push("stop");
        gate.resolve();
      },
      async close() {},
    }));

    const started = JSON.parse(await startAgentSession({ provider: "claude", task: "long", cwd: process.cwd() }, thread("t1")));
    const id = started.session_id as string;
    const stopped = JSON.parse(await stopAgentSession(id, thread("t1")));
    expect(calls).toContain("stop");
    expect(stopped).toMatchObject({ ok: true, state: "ready", stopped: true, provider_session_id: "claude-native" });
    expect(stopped.result).toBe("partial result");

    const sent = JSON.parse(await sendAgentSession({ sessionId: id, prompt: "continue" }, thread("t1")));
    expect(sent.state).toBe("running");
    const ready = await waitForStatus(id, (status) => status.state === "ready");
    expect(ready.result).toBe("second:continue");
    expect(calls).toContain("send:continue");
  });

  it("reports a missing optional runtime with the install target", async () => {
    _clearRuntimePackageTestOverrides();
    const missing = JSON.parse(await startAgentSession({ provider: "codex", task: "first", cwd: process.cwd() }));
    expect(missing).toMatchObject({
      ok: false,
      code: "DEPENDENCY_MISSING",
      package: "@openai/codex-sdk",
      install_target: "runtime:@openai/codex-sdk",
    });
  });

  it("registers as an execute tool with a strict schema", () => {
    expect(registeredCategory("agent_session")).toBe("Agent");
    expect(registeredCapability("agent_session")).toBe("execute");
    expect(agentSessionTool.schema.safeParse({ action: "list" }).success).toBe(true);
    expect(agentSessionTool.schema.safeParse({ action: "start", provider: "claude", task: "x", extra: true }).success).toBe(false);
    expect(agentSessionTool.schema.safeParse({ action: "stop", session_id: "agent_x" }).success).toBe(true);
    expect(agentSessionTool.schema.safeParse({ action: "start", provider: "claude", task: "x", task_name: "label" }).success).toBe(true);
    expect(agentSessionTool.schema.safeParse({
      action: "start",
      provider: "claude",
      task: "x",
      maxTurns: 3,
      maxBudgetUsd: 1.5,
      mcpServers: ["docs"],
      sandboxMode: "read-only",
      approvalPolicy: "never",
      reasoningEffort: "high",
      networkAccess: true,
      webSearch: false,
    }).success).toBe(true);
    expect(agentSessionTool.schema.safeParse({
      action: "start", provider: "claude", task: "x", sandboxMode: "not-a-mode",
    }).success).toBe(false);
  });

  it("forwards the control fields from tool input to the adapter options", async () => {
    const captured: AgentSessionCreateOptions[] = [];
    _setAgentSessionAdapterFactoryForTests(async (options) => {
      captured.push(options);
      return fakeAdapter(options.provider, options);
    });
    const raw = await agentSessionTool.invoke({
      action: "start",
      provider: "claude",
      task: "controls",
      cwd: process.cwd(),
      maxTurns: 3,
      maxBudgetUsd: 1.5,
      mcpServers: ["docs"],
      sandboxMode: "read-only",
      approvalPolicy: "never",
      reasoningEffort: "high",
      networkAccess: true,
      webSearch: false,
    } as never);
    const started = JSON.parse(String(raw));
    expect(started.ok).toBe(true);
    expect(captured[0]).toMatchObject({
      maxTurns: 3,
      maxBudgetUsd: 1.5,
      mcpServers: ["docs"],
      sandboxMode: "read-only",
      approvalPolicy: "never",
      reasoningEffort: "high",
      networkAccess: true,
      webSearch: false,
    });
  });
});
