// ADR-0120, ADR-0122

import { requireRuntimePackage } from "@/lib/dependencies/runtime-package";
import type { McpServerMap } from "./mcp-config";
import { capStep as capped, compactStepValue as compact } from "./agent-session-types";

export type CopilotPermissionVerdict = "approve" | "deny";
export interface CopilotPermissionPrompt {
  kind: string;
  detail: string;
}

export interface CopilotSessionOptions {
  sessionId?: string;
  model?: string;
  workingDirectory: string;
  /** MCP servers to expose to the session; absent or empty means no injection. */
  mcpServers?: McpServerMap;
  onPermission: (prompt: CopilotPermissionPrompt) => CopilotPermissionVerdict;
  onStep: (step: string) => void;
}

export interface CopilotTurnOptions {
  prompt: string;
  timeoutMs: number;
}

export interface CopilotTurnResult {
  content: string;
}

export interface CopilotSessionHandle {
  sessionId: string;
  turn(options: CopilotTurnOptions): Promise<CopilotTurnResult>;
  abort(): Promise<void>;
  disconnect(): Promise<void>;
}

export interface CopilotRuntime {
  createSession(options: CopilotSessionOptions): Promise<CopilotSessionHandle>;
  resumeSession(sessionId: string, options: CopilotSessionOptions): Promise<CopilotSessionHandle>;
  stop(): Promise<void>;
}

export interface CopilotRuntimeConfig {
  runtimePath?: string;
  token?: string;
  baseDirectory?: string;
}

export type CopilotRuntimeFactory = () => Promise<CopilotRuntime>;

export function summarizeToolArguments(_toolName: string, args: unknown): string {
  if (!args || typeof args !== "object") return "";
  const record = args as Record<string, unknown>;
  const preferred = ["command", "filePath", "file_path", "path", "fileName", "url", "pattern", "query", "prompt", "description"];
  for (const key of preferred) {
    const value = record[key];
    if (typeof value === "string" && value.trim()) return capped(value.replace(/\s+/g, " ").trim());
  }
  return capped(compact(args));
}

interface ToolStartData { toolName?: unknown; toolCallId?: unknown; arguments?: unknown }
interface ToolCompleteData {
  toolCallId?: unknown;
  success?: unknown;
  error?: { message?: unknown } | string;
  result?: { content?: unknown } | unknown;
}

export function describeToolStart(data: ToolStartData): { step: string; toolCallId: string | null; toolName: string | null } {
  const toolName = typeof data.toolName === "string" ? data.toolName : null;
  const toolCallId = typeof data.toolCallId === "string" ? data.toolCallId : null;
  if (!toolName) return { step: "", toolCallId, toolName };
  const detail = summarizeToolArguments(toolName, data.arguments);
  return { step: detail ? `→ ${toolName}: ${detail}` : `→ ${toolName}`, toolCallId, toolName };
}

export function describeToolComplete(data: ToolCompleteData, toolName: string | null): string {
  const name = toolName ?? "tool";
  if (data.success !== false) return `✓ ${name}`;
  const error = typeof data.error === "string"
    ? data.error
    : typeof data.error?.message === "string" ? data.error.message : "";
  return error ? `✗ ${name}: ${capped(error.replace(/\s+/g, " ").trim())}` : `✗ ${name}`;
}

export function describePermissionPrompt(request: unknown): CopilotPermissionPrompt {
  const record = (request && typeof request === "object" ? request : {}) as Record<string, unknown>;
  const kind = typeof record.kind === "string" ? record.kind : "unknown";
  const text = (...keys: string[]): string => {
    for (const key of keys) {
      const value = record[key];
      if (typeof value === "string" && value.trim()) return capped(value.replace(/\s+/g, " ").trim());
    }
    return "";
  };
  const detail = kind === "commands"
    ? text("fullCommandText", "intention")
    : kind === "write"
      ? text("resolvedPath", "fileName", "diff")
      : text("fileName", "filePath", "path", "url", "toolName", "intention");
  return { kind, detail };
}

interface MinimalSession {
  sessionId: string;
  on(event: string, handler: (event: { data?: unknown }) => void): unknown;
  sendAndWait(options: { prompt: string }, timeout?: number): Promise<{ data?: { content?: unknown } } | undefined>;
  abort(): Promise<void>;
  disconnect(): Promise<void>;
}

interface MinimalClient {
  start(): Promise<void>;
  stop(): Promise<Error[]>;
  forceStop(): Promise<void>;
  createSession(options: Record<string, unknown>): Promise<MinimalSession>;
  resumeSession(sessionId: string, options: Record<string, unknown>): Promise<MinimalSession>;
}

// ADR-0122
interface CopilotSdkModule extends Record<string, unknown> {
  CopilotClient: new (options: Record<string, unknown>) => MinimalClient;
  RuntimeConnection: {
    forSpawnedStdio(options: Record<string, unknown>): unknown;
  };
}

function sessionConfig(options: CopilotSessionOptions): Record<string, unknown> {
  return {
    ...(options.model ? { model: options.model } : {}),
    workingDirectory: options.workingDirectory,
    ...(options.mcpServers && Object.keys(options.mcpServers).length > 0 ? { mcpServers: options.mcpServers } : {}),
    permissions: {
      onRequest: (request: unknown) => options.onPermission(describePermissionPrompt(request)) === "approve"
        ? { kind: "approve-once" }
        : { kind: "reject", feedback: "Rejected by the Jarela delegate permission policy." },
    },
  };
}

function attachStepFeed(session: MinimalSession, options: CopilotSessionOptions): void {
  const names = new Map<string, string>();
  session.on("tool.execution_start", (event) => {
    const data = (event.data ?? {}) as ToolStartData;
    const described = describeToolStart(data);
    if (described.toolCallId && described.toolName) names.set(described.toolCallId, described.toolName);
    if (described.step) options.onStep(described.step);
  });
  session.on("tool.execution_complete", (event) => {
    const data = (event.data ?? {}) as ToolCompleteData;
    const toolCallId = typeof data.toolCallId === "string" ? data.toolCallId : null;
    const name = toolCallId ? names.get(toolCallId) ?? null : null;
    if (toolCallId) names.delete(toolCallId);
    options.onStep(describeToolComplete(data, name));
  });
  session.on("assistant.message", (event) => {
    const content = (event.data as { content?: unknown } | undefined)?.content;
    if (typeof content === "string" && content.trim()) {
      options.onStep(`Copilot: ${capped(content.replace(/\s+/g, " ").trim())}`);
    }
  });
  session.on("session.error", (event) => {
    const data = (event.data ?? {}) as { message?: unknown; error?: unknown };
    const message = typeof data.message === "string" ? data.message : typeof data.error === "string" ? data.error : "";
    if (message) options.onStep(`✗ session: ${capped(message)}`);
  });
}

function wrapSession(session: MinimalSession, options: CopilotSessionOptions): CopilotSessionHandle {
  attachStepFeed(session, options);
  return {
    sessionId: session.sessionId,
    async turn({ prompt, timeoutMs }) {
      const message = await session.sendAndWait({ prompt }, timeoutMs);
      const content = message?.data?.content;
      return { content: typeof content === "string" ? content.trim() : "" };
    },
    async abort() {
      try { await session.abort(); } catch { /* turn already settled */ }
    },
    async disconnect() {
      try { await session.disconnect(); } catch { /* already disconnected */ }
    },
  };
}

async function createSdkRuntime(config: CopilotRuntimeConfig): Promise<CopilotRuntime> {
  // ADR-0122
  const sdk = requireRuntimePackage<CopilotSdkModule>(
    "@microsoft/copilot-sdk",
    "The Copilot delegate",
  );
  const client = new sdk.CopilotClient({
    mode: "coding-agent",
    runtime: sdk.RuntimeConnection.forSpawnedStdio({
      ...(config.runtimePath ? { path: config.runtimePath } : {}),
      ...(config.baseDirectory ? { baseDirectory: config.baseDirectory } : {}),
    }),
    ...(config.token ? { github: { token: config.token } } : {}),
  }) as unknown as MinimalClient;
  try {
    await client.start();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`Copilot runtime failed to start: ${message}`);
  }
  return {
    createSession: async (options) => wrapSession(await client.createSession({
      ...sessionConfig(options), ...(options.sessionId ? { sessionId: options.sessionId } : {}),
    }), options),
    resumeSession: async (sessionId, options) => wrapSession(await client.resumeSession(sessionId, sessionConfig(options)), options),
    async stop() { await client.stop(); },
  };
}

let runtimeFactory: CopilotRuntimeFactory = () => createSdkRuntime(currentRuntimeConfig());

export interface RuntimeOverrides { runtimePath?: string; token?: string; baseDirectory?: string }

let overrides: RuntimeOverrides = {};

export function configureCopilotRuntime(next: RuntimeOverrides): void {
  overrides = { ...next };
}

export function currentRuntimeConfig(): CopilotRuntimeConfig {
  return { ...overrides };
}

export function _setCopilotRuntimeFactoryForTests(factory: CopilotRuntimeFactory | null): void {
  runtimeFactory = factory ?? (() => createSdkRuntime(currentRuntimeConfig()));
}

interface RuntimeSlot { key: string; runtime: Promise<CopilotRuntime> }
const RUNTIME_SYM: unique symbol = Symbol.for("@jarela/copilot-runtime");
type GlobalWithRuntime = typeof globalThis & { [RUNTIME_SYM]?: RuntimeSlot };

export async function copilotRuntime(): Promise<CopilotRuntime> {
  const config = currentRuntimeConfig();
  const key = JSON.stringify([config.runtimePath ?? null, config.token ?? null, config.baseDirectory ?? null]);
  const holder = globalThis as GlobalWithRuntime;
  const existing = holder[RUNTIME_SYM];
  if (existing?.key === key) return existing.runtime;
  const slot: RuntimeSlot = { key, runtime: runtimeFactory() };
  holder[RUNTIME_SYM] = slot;
  try {
    return await slot.runtime;
  } catch (error) {
    if (holder[RUNTIME_SYM] === slot) delete holder[RUNTIME_SYM];
    throw error;
  }
}

export async function stopCopilotRuntime(): Promise<void> {
  const holder = globalThis as GlobalWithRuntime;
  const slot = holder[RUNTIME_SYM];
  if (!slot) return;
  delete holder[RUNTIME_SYM];
  try { await (await slot.runtime).stop(); } catch { /* runtime already gone */ }
}
