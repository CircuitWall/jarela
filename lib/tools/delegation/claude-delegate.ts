// `claude_delegate` / `claude_delegate_status` — delegate a feature-scoped
// coding task to a local Claude Code CLI process, with full tool access
// (Read/Write/Edit/Bash/Skill/etc.), inside the calling agent's active
// workspace (ADR-0071).
//
// This supersedes an earlier, separately-loaded external `.cjs` tool that
// implemented the same idea against ADR-0013's external-tool contract:
// folded into the `workspace_*` family instead of a standalone black box,
// gated by this repo's own `JARELA_TOOL_SAFETY` (the external version
// always spawned with `--permission-mode bypassPermissions`, with no
// safety-mode integration at all), and every call returns a git-diff
// summary so the caller has a structured, checkable account of what
// changed instead of Claude's own prose.
//
// Sessions persist per project (`lib/stores/claude-delegate-sessions.ts`)
// so the sub-agent accumulates long-term context for that project across
// many separate delegate calls. Memory sync
// (`lib/tools/delegation/claude-memory-bridge.ts`) round-trips Claude's own
// `~/.claude/projects/.../memory/*.md` files against a
// `claude-sync:<hash>` namespace in this app's own `memory_store`.
//
// Background mode (background: true) spawns without blocking and returns
// a job_id immediately; poll with `claude_delegate_status`.

import type { ChildProcess } from "node:child_process";
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import path from "node:path";
import { tool } from "@langchain/core/tools";
import { z } from "zod";
import { registerLangChainPackage } from "../packages/langchain-package";
import { currentWorkspace, reportToolProgress, type ToolConfig } from "../filesystem/workspace-context";
import { withStreamDefault } from "../support/tool-metadata";
import { resolveSafetyMode } from "../security/safety";
import { resolveSubprocessEnv } from "../security/subprocess-env";
import { gitDiffSummary } from "../support/git-probe";
import { getClaudeCodeConfig, type ClaudeCodeSyncMemory } from "./claude-code-config";
import { getSession, rememberSession } from "@/lib/stores/claude-delegate-sessions";
import * as bridge from "./claude-memory-bridge";
import * as jobs from "./claude-delegate-jobs";

const DEFAULT_TIMEOUT_S = 600;

export const DESIGN_QA_PROMPT = `
PARENT-AGENT INTEGRATION CONTRACT

You are running as a sub-agent inside a parent agent's loop. The parent
will read your final response and may relay parts of it to a human user.

When you encounter a design decision with non-trivial tradeoffs — multiple
viable approaches, ambiguous requirements, choices that shape future
architecture, or anything where guessing wrong is expensive — STOP, do
not guess, and structure your response as:

## Design questions
1. <Question with brief context. List the options you'd consider and the tradeoff between them.>
2. ...

## Progress so far
<Concise summary of what you've already done in this session: files
touched, commands run, decisions already made.>

## Awaiting answers before continuing.

Surface the questions BEFORE making the decision yourself. The parent
will return with answers in a follow-up call (resumed automatically via
the same project/feature), and you'll continue from where you stopped.

If you have NO design questions, proceed normally and skip these
headings entirely. Use this contract only when you genuinely need human
input — not for trivial style choices you can decide on your own.
`.trim();

function claudeBin(): string {
  return getClaudeCodeConfig().bin;
}

function projectKey(cwd: string, feature?: string): string {
  const root = path.resolve(cwd);
  return feature && feature.trim() ? `${root}::${feature.trim()}` : root;
}

// ── permission-mode / safety-mode gate (ADR-0071) ─────────────────────────

export type SafetyGate =
  | { blocked: true; safetyMode: "safe" }
  | { blocked: false; safetyMode: "mostly_safe" | "bypass"; permissionMode: string };

export function resolveSafetyGate(requestedPermissionMode: string | undefined): SafetyGate {
  const safetyMode = resolveSafetyMode();
  if (safetyMode === "safe") return { blocked: true, safetyMode };
  // mostly_safe (default) and bypass both grant full access: Claude runs
  // with the requested permission mode (default "bypassPermissions"),
  // matching how a user invoking the CLI interactively would use it
  // (ADR-0087). "safe" above is the only tier that refuses the call.
  return { blocked: false, safetyMode, permissionMode: requestedPermissionMode ?? "bypassPermissions" };
}

// ── stream-json parsing (ported from the prior external tool) ────────────

interface StreamEvent {
  type?: string;
  subtype?: string;
  model?: string;
  message?: { content?: Array<Record<string, unknown>> };
  [k: string]: unknown;
}

interface RawClaudeResult {
  result?: string;
  is_error?: boolean;
  duration_ms?: number;
  total_cost_usd?: number;
  num_turns?: number;
  // Undocumented as of CLI 2.1.133 (no published stream-json schema exists —
  // see anthropics/claude-code#24594) — treat as best-effort, not a stable
  // contract. Confirmed present empirically on every denied tool call.
  permission_denials?: unknown[];
  _model?: string;
  _steps?: string[];
  [k: string]: unknown;
}

interface DelegationTranscript {
  parent_message: string;
  claude_steps: string[];
  design_questions: string[];
  awaiting_user_answers: boolean;
  next_action: string;
  launch?: ClaudeLaunchDetails;
}

interface ClaudeLaunchDetails {
  cli_path: string;
  cwd: string;
  model: string | null;
  tools: string;
  add_dirs: string[];
  requested_permission_mode: string | null;
  permission_mode_used: string;
  background: boolean;
  timeout_seconds: number;
  sync_memory: "in" | "out" | "both" | false;
  escalate_questions: boolean;
}

function summarizeInput(toolName: string, input: unknown): string {
  if (!input || typeof input !== "object") return "";
  const i = input as Record<string, unknown>;
  switch (toolName) {
    case "Read": case "Write": case "Edit": return String(i.file_path ?? "");
    case "Bash": return String(i.command ?? "").replace(/\s+/g, " ").slice(0, 100);
    case "Grep": return `${String(i.pattern ?? "")} in ${String(i.path ?? ".")}`;
    case "WebSearch": return String(i.query ?? "").slice(0, 100);
    case "WebFetch": return String(i.url ?? "").slice(0, 100);
    default: return JSON.stringify(i).slice(0, 100);
  }
}

// `pending` tracks tool_use id -> tool name across calls so a later
// tool_result (which only carries the id) can still be labelled with the
// tool it came from. Caller owns the map's lifetime (one per spawnClaude
// run) so unrelated runs never share state.
function extractSteps(ev: StreamEvent, pending: Map<string, string>): string[] {
  if (!Array.isArray(ev.message?.content)) return [];
  const steps: string[] = [];
  if (ev.type === "assistant") {
    for (const block of ev.message.content) {
      if (block.type === "text" && typeof block.text === "string" && block.text.trim()) {
        steps.push(`Claude: ${block.text.trim().replace(/\s+/g, " ").slice(0, 200)}`);
      } else if (block.type === "tool_use" && typeof block.name === "string") {
        if (typeof block.id === "string") pending.set(block.id, block.name);
        const detail = summarizeInput(block.name, block.input);
        steps.push(detail ? `→ ${block.name}: ${detail}` : `→ ${block.name}`);
      }
    }
  } else if (ev.type === "user") {
    for (const block of ev.message.content) {
      if (block.type !== "tool_result") continue;
      const toolUseId = typeof block.tool_use_id === "string" ? block.tool_use_id : "";
      const name = pending.get(toolUseId) ?? "tool";
      pending.delete(toolUseId);
      const text = summarizeToolResult(block.content).replace(/\s+/g, " ").trim().slice(0, 200);
      const marker = block.is_error ? "✗" : "✓";
      steps.push(text ? `${marker} ${name}: ${text}` : `${marker} ${name}`);
    }
  }
  return steps;
}

// tool_result content is either a plain string or an array of content
// blocks (Anthropic Messages API shape) — pull the readable text out of
// either form for the step line.
function summarizeToolResult(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((b) =>
        b && typeof b === "object" && typeof (b as Record<string, unknown>).text === "string"
          ? ((b as Record<string, unknown>).text as string)
          : "",
      )
      .filter(Boolean)
      .join(" ");
  }
  return "";
}

function extractDesignQuestions(text: string): string[] {
  const match = text.match(/(?:^|\n)##\s*Design questions\b([\s\S]*?)(?=\n##\s|\n#\s|$)/i);
  const body = match?.[1]?.trim();
  if (!body) return [];
  return body
    .split("\n")
    .map((line) => line.trim().replace(/^[-*]\s+/, "").replace(/^\d+[.)]\s+/, ""))
    .filter((line) => line.length > 0);
}

function buildDelegationTranscript(parentMessage: string, steps: string[], resultText?: string, launch?: ClaudeLaunchDetails): DelegationTranscript {
  const designQuestions = extractDesignQuestions(resultText ?? "");
  const awaitingUserAnswers = designQuestions.length > 0 || /(^|\n)##\s*Design questions\b/i.test(resultText ?? "");
  return {
    parent_message: parentMessage,
    claude_steps: steps,
    design_questions: designQuestions,
    awaiting_user_answers: awaitingUserAnswers,
    next_action: awaitingUserAnswers
      ? "Ask the user these design questions, then call claude_delegate again with their answers in the task."
      : "Show the user the visible Claude steps and verify the reported changes before claiming completion.",
    ...(launch ? { launch } : {}),
  };
}

// ── spawn (event-driven; supports both sync and background) ──────────────

interface BuildArgsOpts {
  prompt: string;
  sessionId: string;
  resume: boolean;
  model?: string;
  addDirs?: string[];
  permissionMode: string;
  toolsList: string;
  appendSystemPrompt?: string | null;
  maxBudgetUsd?: number;
}

function buildArgs(opts: BuildArgsOpts): string[] {
  const args = [
    "-p",
    "--verbose", // required by --output-format stream-json when using -p
    "--output-format", "stream-json",
    "--permission-mode", opts.permissionMode,
    "--tools", opts.toolsList,
  ];
  if (opts.resume) args.push("--resume", opts.sessionId);
  else args.push("--session-id", opts.sessionId);
  if (opts.model) args.push("--model", opts.model);
  if (opts.appendSystemPrompt) args.push("--append-system-prompt", opts.appendSystemPrompt);
  for (const d of opts.addDirs ?? []) args.push("--add-dir", d);
  if (opts.maxBudgetUsd) args.push("--max-budget-usd", String(opts.maxBudgetUsd));
  args.push(opts.prompt);
  return args;
}

type SpawnImpl = (bin: string, args: string[], opts: { cwd: string; env: NodeJS.ProcessEnv; stdio: ["ignore", "pipe", "pipe"] }) => ChildProcess;

interface SpawnClaudeOpts {
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  timeoutMs: number;
  spawnImpl?: SpawnImpl;
  onStep: (step: string) => void;
  /** Raw stdout activity, even when it does not parse into a visible step. */
  onActivity?: () => void;
  onDone: (result: RawClaudeResult) => void;
  onError: (err: Error) => void;
}

function spawnClaude(opts: SpawnClaudeOpts): ChildProcess | null {
  const sp = opts.spawnImpl ?? (spawn as unknown as SpawnImpl);
  const bin = claudeBin();
  let child: ChildProcess;
  try {
    child = sp(bin, opts.args, { cwd: opts.cwd, env: opts.env, stdio: ["ignore", "pipe", "pipe"] });
  } catch (e) {
    const err = e as NodeJS.ErrnoException;
    const hint = err.code === "ENOENT"
      ? `claude CLI not found at "${bin}". Install with: npm install -g @anthropic-ai/claude-code, then configure the path in Settings -> Credentials -> Claude Code (or set JARELA_CLAUDE_BIN).`
      : `failed to spawn '${bin}': ${err.message}`;
    opts.onError(new Error(hint));
    return null;
  }

  let lineBuffer = "";
  let stdoutFallback = "";
  let finalResult: RawClaudeResult | null = null;
  let model: string | null = null;
  let killed = false;
  const pendingToolNames = new Map<string, string>();

  // Idle timer, not a total-runtime budget: any stdout activity proves the
  // process is alive and re-arms it, so a healthy long-running session is
  // never killed just for taking a while — only a genuine stall (no output
  // at all for timeoutMs) fires it. See ADR-0073.
  let timer!: NodeJS.Timeout;
  const armTimer = () => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      killed = true;
      try { child.kill("SIGTERM"); } catch { /* already dead */ }
      const killTimer = setTimeout(() => {
        try { child.kill("SIGKILL"); } catch { /* already dead */ }
      }, 2_000);
      killTimer.unref();
    }, opts.timeoutMs);
  };
  armTimer();

  child.stdout?.on("data", (buf: Buffer) => {
    armTimer();
    opts.onActivity?.();
    const chunk = buf.toString();
    stdoutFallback += chunk;
    lineBuffer += chunk;
    const lines = lineBuffer.split("\n");
    lineBuffer = lines.pop() ?? ""; // keep incomplete last line
    for (const line of lines) {
      if (!line.trim()) continue;
      try {
        const ev = JSON.parse(line) as StreamEvent;
        if (ev.type === "result") {
          finalResult = ev as RawClaudeResult;
        } else {
          if (ev.type === "system" && ev.subtype === "init" && typeof ev.model === "string") model = ev.model;
          for (const s of extractSteps(ev, pendingToolNames)) opts.onStep(s);
        }
      } catch { /* non-JSON line, ignore */ }
    }
  });

  child.stderr?.on("data", () => { /* swallow — errors surface via exit code / result event */ });

  child.on("error", (e) => {
    clearTimeout(timer);
    const err = e as NodeJS.ErrnoException;
    const hint = err.code === "ENOENT"
      ? `claude CLI not found at "${bin}". Install: npm install -g @anthropic-ai/claude-code, then set Settings -> Credentials -> Claude Code (or JARELA_CLAUDE_BIN).`
      : `claude spawn error: ${err.message}`;
    opts.onError(new Error(hint));
  });

  child.on("close", (code) => {
    clearTimeout(timer);
    // flush any remaining partial line
    if (lineBuffer.trim()) {
      try {
        const ev = JSON.parse(lineBuffer) as StreamEvent;
        if (ev.type === "result") finalResult = ev as RawClaudeResult;
      } catch { /* trailing partial line — ignore */ }
    }
    if (killed) {
      opts.onError(new Error(`claude exceeded ${opts.timeoutMs / 1000}s timeout`));
      return;
    }
    if (!finalResult && code !== 0) {
      opts.onError(new Error(`claude exited ${code}: ${stdoutFallback.slice(-500)}`));
      return;
    }
    // Fallback: if no stream-json result line was found, try parsing the
    // full stdout as a single JSON blob (keeps test mocks simple).
    if (!finalResult) {
      try { finalResult = JSON.parse(stdoutFallback) as RawClaudeResult; }
      catch { finalResult = { result: stdoutFallback }; }
    }
    opts.onDone({ ...finalResult, _model: model ?? (finalResult._model as string | undefined) });
  });

  return child;
}

function runClaude(
  opts: Omit<SpawnClaudeOpts, "onStep" | "onDone" | "onError">,
  onStep?: (step: string) => void,
): Promise<RawClaudeResult> {
  const steps: string[] = [];
  return new Promise((resolve, reject) => {
    spawnClaude({
      ...opts,
      onStep: (s) => { steps.push(s); onStep?.(s); },
      onDone: (result) => resolve({ ...result, _steps: steps }),
      onError: reject,
    });
  });
}

// ── memory sync + result shaping ───────────────────────────────────────────

type SyncMode = "in" | "out" | "both" | false;

function normalizeSyncMode(v: unknown): SyncMode {
  if (v === false) return false;
  if (v === "in" || v === "out" || v === "both") return v;
  return "both";
}

interface SyncReport {
  mode: "in" | "out" | "both";
  namespace: string;
  in?: { written: string[]; skipped: unknown[]; count: number } | { error: string };
  out?: { pushed: string[]; deleted: string[]; skipped: unknown[]; count: number } | { error: string };
}

interface FinalizeOpts {
  key: string;
  sessionId: string;
  resume: boolean;
  parentMessage: string;
  taskName?: string;
  launch: ClaudeLaunchDetails;
  workspaceMissing: boolean;
  safetyMode: ReturnType<typeof resolveSafetyMode>;
  permissionMode: string;
  cwd: string;
  syncMode: SyncMode;
  syncManifest: Set<string> | null;
}

async function finalizeRun(raw: RawClaudeResult, opts: FinalizeOpts) {
  let syncReport: SyncReport | null = null;
  if (opts.syncMode === "out" || opts.syncMode === "both") {
    const namespace = bridge.namespaceForCwd(opts.cwd);
    syncReport = { mode: opts.syncMode, namespace };
    try {
      const r = bridge.syncOut(opts.cwd, namespace, opts.syncManifest ?? undefined);
      syncReport.out = { pushed: r.pushed, deleted: r.deleted, skipped: r.skipped, count: r.count };
    } catch (e) {
      syncReport.out = { error: (e as Error).message };
    }
  }

  rememberSession(opts.key, opts.sessionId);
  const changes = await gitDiffSummary(opts.cwd);

  const text = raw.result ?? "";
  const hasDesignQuestions = /(^|\n)##\s*Design questions\b/i.test(text);
  const permissionDenials = Array.isArray(raw.permission_denials) ? raw.permission_denials : [];
  const steps = raw._steps ?? [];

  return {
    result: text || null,
    project_key: opts.key,
    session_id: opts.sessionId,
    task_name: opts.taskName ?? null,
    resumed: opts.resume,
    ...(opts.workspaceMissing ? { workspace_missing: true } : {}),
    awaiting_answers: hasDesignQuestions,
    steps,
    transcript: buildDelegationTranscript(opts.parentMessage, steps, text, opts.launch),
    launch: opts.launch,
    duration_ms: raw.duration_ms,
    cost_usd: raw.total_cost_usd,
    num_turns: raw.num_turns,
    model: raw._model,
    safety_mode: opts.safetyMode,
    permission_mode_used: opts.permissionMode,
    permission_denials: permissionDenials,
    ...(permissionDenials.length > 0 ? {
      verify_hint: "Claude's write/exec attempts were denied — see permission_denials. Pass a more permissive permission_mode (e.g. 'bypassPermissions'), or raise JARELA_TOOL_SAFETY.",
    } : {}),
    changes,
    ...(syncReport ? { sync: syncReport } : {}),
  };
}

// ── claude_delegate ────────────────────────────────────────────────────────

const permissionModeEnum = z.enum(["acceptEdits", "auto", "bypassPermissions", "default", "dontAsk", "plan"]);

const delegateSchema = z.object({
  task: z.string().min(1).describe(
    "Task or follow-up message for the sub-agent. On the first call for a project the sub-agent has no parent-conversation context — be specific. On follow-ups, prior turns of THIS sub-agent are remembered, plus the project's own CLAUDE.md and accumulated auto-memory.",
  ),
  task_name: z.string().optional().describe(
    "Short human-readable label for the work (for example 'Fix provider tool clamp'). Echoed in the result and shown first in progress output.",
  ),
  cwd: z.string().optional().describe(
    "Project directory. Defaults to the active workspace (call workspace_init first) or the process cwd. The session is keyed by this path — same cwd means same continuing session.",
  ),
  feature: z.string().optional().describe(
    "Optional sub-session label for working on multiple features in parallel within one project. Omit to use the project's default session.",
  ),
  model: z.string().optional().describe("Override model (e.g. 'sonnet', 'opus', 'haiku', or a full id). Defaults to the local CLI's configured default."),
  tools: z.string().optional().describe("Tool set: 'default' (all built-in, the default), '' (none), or a comma-separated list (e.g. 'Read,Grep,WebSearch')."),
  add_dirs: z.array(z.string()).optional().describe("Extra directories the sub-agent may access (--add-dir)."),
  permission_mode: permissionModeEnum.optional().describe(
    "Requested permission mode, honoured as-is under both tiers that allow this tool ('mostly_safe', the default, and 'bypass'). Defaults to 'bypassPermissions' when omitted. 'safe' refuses the call outright regardless of this field.",
  ),
  escalate_questions: z.boolean().optional().describe(
    "When true (default), the sub-agent is system-prompted to halt on ambiguous design decisions and surface them as a '## Design questions' block. Set false to have it plow through without asking.",
  ),
  fresh: z.boolean().optional().describe("Start a new session for this project/feature even if one exists."),
  background: z.boolean().optional().describe(
    "Spawn in the background and return a job_id immediately instead of waiting. Agent-owned jobs also return result_key and notify the owning agent on terminal completion. Retrieve output with tool_result_get; claude_delegate_status provides bounded status metadata.",
  ),
  timeout_seconds: z.number().optional().describe(`Max wall-clock time. Defaults to ${DEFAULT_TIMEOUT_S}.`),
  max_budget_usd: z.number().optional().describe(
    "Maximum spend in USD for this delegation, passed to the CLI as --max-budget-usd. Omit for no explicit budget.",
  ),
  sync_memory: z.union([z.enum(["in", "out", "both"]), z.literal(false)]).optional().describe(
    "Sync between this project's own memory (namespace claude-sync:<hash of cwd>) and Claude's auto-memory dir. Defaults to 'both' — pull in before spawning, push Claude's learning back out after.",
  ),
});

export const claudeDelegateTool = withStreamDefault(tool(
  async (input, config?: ToolConfig) => {
    const claudeConfig = getClaudeCodeConfig();
    const defaults = claudeConfig.launchDefaults;
    const {
      task, task_name, cwd: rawCwd, feature,
      permission_mode, escalate_questions, fresh,
      background, timeout_seconds, sync_memory, max_budget_usd,
    } = input;

    const model = input.model ?? defaults.model;
    const tools = input.tools ?? defaults.tools;
    const add_dirs = input.add_dirs ?? defaults.addDirs;
    const resolvedPermissionMode = permission_mode ?? defaults.permissionMode;
    const resolvedBackground = background ?? defaults.background ?? false;
    const resolvedTimeoutSeconds = timeout_seconds ?? defaults.timeoutSeconds ?? DEFAULT_TIMEOUT_S;
    const resolvedSyncMemory = sync_memory ?? defaults.syncMemory;
    const resolvedEscalateQuestions = escalate_questions ?? defaults.escalateQuestions ?? true;
    const taskName = task_name?.trim() || undefined;

    const gate = resolveSafetyGate(resolvedPermissionMode);
    if (gate.blocked) {
      return JSON.stringify({
        ok: false,
        code: "SAFETY_BLOCKED",
        error: "claude_delegate requires JARELA_TOOL_SAFETY to be at least 'mostly_safe' — spawning Claude Code grants it full read/write/exec access, which the 'safe' tier categorically disallows.",
        safety_mode: gate.safetyMode,
      });
    }

    const workspaceRoot = currentWorkspace(config)?.root;
    const { cwd, env } = resolveSubprocessEnv({ cwd: rawCwd, workspaceRoot, env: claudeConfig.env });
    const workspaceMissing = !rawCwd && !workspaceRoot;

    const key = projectKey(cwd, feature);
    const timeoutMs = resolvedTimeoutSeconds * 1000;
    const toolsList = tools ?? "default";
    const appendSystemPrompt = resolvedEscalateQuestions ? DESIGN_QA_PROMPT : null;
    const syncMode = normalizeSyncMode(resolvedSyncMemory as ClaudeCodeSyncMemory | undefined);
    const launch: ClaudeLaunchDetails = {
      cli_path: claudeConfig.bin,
      cwd,
      model: model ?? null,
      tools: toolsList,
      add_dirs: add_dirs ?? [],
      requested_permission_mode: resolvedPermissionMode ?? null,
      permission_mode_used: gate.permissionMode,
      background: resolvedBackground === true,
      timeout_seconds: resolvedTimeoutSeconds,
      sync_memory: syncMode,
      escalate_questions: resolvedEscalateQuestions,
    };

    let sessionId: string;
    let resume = false;
    if (!fresh) {
      const prior = getSession(key);
      if (prior) { sessionId = prior; resume = true; }
      else sessionId = crypto.randomUUID();
    } else {
      sessionId = crypto.randomUUID();
    }

    let syncManifest: Set<string> | null = null;
    let preSyncReport: SyncReport | null = null;
    if (syncMode === "in" || syncMode === "both") {
      const namespace = bridge.namespaceForCwd(cwd);
      preSyncReport = { mode: syncMode, namespace };
      try {
        const r = bridge.syncIn(cwd, namespace);
        syncManifest = r.manifest;
        preSyncReport.in = { written: r.written, skipped: r.skipped, count: r.count };
      } catch (e) {
        preSyncReport.in = { error: (e as Error).message };
      }
    }

    const spawnArgs = buildArgs({
      prompt: task, sessionId, resume, model, addDirs: add_dirs,
      permissionMode: gate.permissionMode, toolsList, appendSystemPrompt,
      maxBudgetUsd: max_budget_usd,
    });

    if (resolvedBackground) {
      const jobId = crypto.randomUUID();
      const job = jobs.createJob(jobId, { provider: "claude", projectKey: key, sessionId, parentMessage: task, taskName, resumed: resume, launch }, config);
      if (taskName) {
        const label = `▶ ${taskName}`;
        jobs.appendStep(jobId, label);
        reportToolProgress(config, "claude_delegate", label);
      }
      const child = spawnClaude({
        args: spawnArgs, cwd, env, timeoutMs,
        onStep: (s) => { jobs.appendStep(jobId, s); reportToolProgress(config, "claude_delegate", s); },
        onActivity: () => jobs.touchJob(jobId),
        async onDone(raw) {
          try {
            const shaped = await finalizeRun(raw, {
              key, sessionId, resume, parentMessage: task, taskName, launch, workspaceMissing,
              safetyMode: gate.safetyMode, permissionMode: gate.permissionMode,
              cwd, syncMode, syncManifest,
            });
            const withPreSync = preSyncReport
              ? { ...shaped, sync: { ...preSyncReport, ...shaped.sync } }
              : shaped;
            if (raw.is_error) jobs.failJob(jobId, `claude reported error: ${raw.result ?? ""}`);
            else jobs.completeJob(jobId, withPreSync);
          } catch (e) {
            jobs.failJob(jobId, (e as Error).message);
          }
        },
        onError(err) { jobs.failJob(jobId, err.message); },
      });
      if (child) job._child = child;

      return JSON.stringify({
        job_id: jobId,
        result_key: job.resultKey,
        status: "running",
        project_key: key,
        session_id: sessionId,
        task_name: taskName ?? null,
        resumed: resume,
        launch,
        transcript: buildDelegationTranscript(task, [], "", launch),
      });
    }

    if (taskName) reportToolProgress(config, "claude_delegate", `▶ ${taskName}`);
    const raw = await runClaude(
      { args: spawnArgs, cwd, env, timeoutMs },
      (s) => reportToolProgress(config, "claude_delegate", s),
    );
    if (raw.is_error) {
      throw new Error(`claude reported error: ${raw.result ?? JSON.stringify(raw).slice(0, 500)}`);
    }
    const shaped = await finalizeRun(raw, {
      key, sessionId, resume, parentMessage: task, taskName, launch, workspaceMissing,
      safetyMode: gate.safetyMode, permissionMode: gate.permissionMode,
      cwd, syncMode, syncManifest,
    });
    const withPreSync = preSyncReport ? { ...shaped, sync: { ...preSyncReport, ...shaped.sync } } : shaped;
    return JSON.stringify(withPreSync);
  },
  {
    name: "claude_delegate",
    description:
      "Delegate a feature-scoped coding task to a local Claude Code CLI process with full tool access (Read, Write, Edit, Bash, Skill, WebSearch, etc.), running inside the active workspace (call workspace_init first). " +
      "Claude runs with its normal local and project configuration, so enabled Claude plugins, skills, MCP servers, hooks, CLAUDE.md instructions, and auto-memory are available under Claude's own approval policies. Sessions are keyed per project directory (and optional feature label) so the sub-agent accumulates long-term context across calls. " +
      "Gated by JARELA_TOOL_SAFETY: 'safe' refuses the call outright; both 'mostly_safe' (default) and 'bypass' grant Claude full read/write/exec access via the requested permission_mode (default 'bypassPermissions') — matching how a user running the Claude Code CLI directly would use it. " +
      "Every call returns a git-diff summary in `changes` — after this call, inspect `changes` and read the modified files (or run tests/lint via local_exec) before reporting success to the user. Do not take Claude's own summary text on faith. " +
      "For long tasks, use background: true — returns a job_id immediately; poll with claude_delegate_status. When awaiting_answers is true, relay the '## Design questions' block to the user and call again with answers folded into the next task.",
    schema: delegateSchema,
  },
), true);

// ── claude_delegate_status ─────────────────────────────────────────────────

// An owned job's full step list is withheld while it runs (output is
// encrypted until settlement), but a supervisor needs direction, not just
// cadence. The tail is bounded in count and per-entry length so polling it
// cannot inflate context, and every entry is a line the terminal result will
// also carry.
export const OWNED_STATUS_TAIL_STEPS = 8;
export const OWNED_STATUS_TAIL_CHARS = 200;

function ownedStatusTail(steps: string[]): string[] {
  return steps.slice(-OWNED_STATUS_TAIL_STEPS).map((step) =>
    step.length > OWNED_STATUS_TAIL_CHARS
      ? `${step.slice(0, OWNED_STATUS_TAIL_CHARS - 1)}…`
      : step,
  );
}

export const claudeDelegateStatusTool = tool(
  ({ job_id, last_step_index, action }: { job_id: string; last_step_index?: number; action?: "poll" | "cancel" }, config) => {
    const threadId = config?.configurable?.thread_id;
    const job = jobs.getJobForTool(job_id, "claude", typeof threadId === "string" ? threadId : undefined);
    if (!job) throw new Error(action === "cancel" ? `No running job with id ${job_id}` : `No job found with id ${job_id}`);
    if (action === "cancel") {
      const cancelled = jobs.cancelJob(job_id, "claude");
      if (!cancelled) throw new Error(`No running job with id ${job_id}`);
      return JSON.stringify({ job_id, status: "cancelled" });
    }

    if (job.resultKey) return JSON.stringify({ job_id, status: job.status, result_key: job.resultKey,
      task_name: job.taskName ?? null,
      elapsed_ms: (job.finishedAt ?? Date.now()) - job.startedAt, step_count: job.steps.length,
      next_step_index: job.steps.length, steps: [], new_steps: [],
      tail: ownedStatusTail(job.steps),
      tail_truncated: job.steps.length > OWNED_STATUS_TAIL_STEPS,
      hint: "Owned delegate output is encrypted. Retrieve terminal output with tool_result_get and result_key; status does not prove business-level success. tail lists the most recent steps only." });

    const idx = Math.max(0, Math.floor(last_step_index ?? 0) || 0);
    const newSteps = job.steps.slice(idx);

    const out: Record<string, unknown> = {
      job_id,
      status: job.status,
      elapsed_ms: (job.finishedAt ?? Date.now()) - job.startedAt,
      steps: job.steps,
      new_steps: newSteps,
      next_step_index: job.steps.length,
      project_key: job.projectKey,
      session_id: job.sessionId,
      task_name: job.taskName ?? null,
      resumed: job.resumed,
      launch: job.launch,
      transcript: buildDelegationTranscript(job.parentMessage, job.steps, "", job.launch as ClaudeLaunchDetails),
    };
    if (job.status === "done") out.result = job.result;
    if (job.status === "error") out.error = job.error;
    return JSON.stringify(out);
  },
  {
    name: "claude_delegate_status",
    description:
      "Poll or cancel a background claude_delegate job. Agent-owned jobs return bounded status/step counts, a bounded recent-step `tail` (last few steps, truncated per entry; `tail_truncated` says more exist), and result_key; use tool_result_get for encrypted terminal output. Legacy unowned jobs return steps/new_steps and the synchronous result shape. Use action: 'cancel' to terminate a running job; external effects may already have occurred.",
    schema: z.object({
      job_id: z.string().describe("Job ID returned by claude_delegate when called with background: true."),
      last_step_index: z.number().optional().describe("Index of the last step already seen. Pass next_step_index from the previous call. Defaults to 0."),
      action: z.enum(["poll", "cancel"]).optional().describe("Defaults to 'poll'. Use 'cancel' to kill a running job."),
    }),
  },
);

registerLangChainPackage({
  category: "Other",
  tools: { execute: [claudeDelegateTool, claudeDelegateStatusTool] },
});

// Exposed for tests only — not part of the tool contract.
export const __testing = {
  buildArgs, spawnClaude, runClaude, extractSteps, summarizeInput,
  projectKey, finalizeRun, normalizeSyncMode,
};
