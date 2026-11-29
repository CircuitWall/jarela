import type { ChildProcess } from "node:child_process";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { platform } from "node:os";
import path from "node:path";
import { tool } from "@langchain/core/tools";
import { z } from "zod";
import { getIntegrationRaw } from "@/lib/stores/integrations";
import { gitDiffSummary } from "../support/git-probe";
import { registerLangChainPackage } from "../packages/langchain-package";
import { resolveSafetyMode } from "../security/safety";
import { resolveSubprocessEnv } from "../security/subprocess-env";
import { withStreamDefault } from "../support/tool-metadata";
import { currentWorkspace, reportToolProgress, type ToolConfig } from "../filesystem/workspace-context";
import { getSession, rememberSession } from "@/lib/stores/codex-delegate-sessions";
import * as jobs from "./claude-delegate-jobs";
import { getCodexDelegateJobStatus } from "./codex-delegate-status";

const INTEGRATION_ID = "openai-codex";
const DEFAULT_TIMEOUT_SECONDS = 600;

function clean(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed || undefined;
}

function timeoutFrom(value: string | undefined): number | undefined {
  const parsed = Number(clean(value));
  return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
}

function listFrom(value: string | undefined): string[] | undefined {
  const normalized = clean(value);
  if (!normalized) return undefined;
  const entries = normalized.split(/[\n,]/).map((entry) => entry.trim()).filter(Boolean);
  return entries.length > 0 ? entries : undefined;
}

export function getCodexConfig() {
  const saved = getIntegrationRaw(INTEGRATION_ID);
  const apiKey = clean(saved?.api_key) ?? clean(process.env.CODEX_API_KEY);
  return {
    bin: clean(saved?.cli_path) ?? clean(process.env.JARELA_CODEX_BIN) ?? "codex",
    model: clean(saved?.default_model) ?? clean(process.env.JARELA_CODEX_DEFAULT_MODEL),
    profile: clean(saved?.default_profile) ?? clean(process.env.JARELA_CODEX_DEFAULT_PROFILE),
    addDirs: listFrom(clean(saved?.default_add_dirs) ?? clean(process.env.JARELA_CODEX_DEFAULT_ADD_DIRS)),
    timeoutSeconds: timeoutFrom(saved?.default_timeout_seconds) ?? timeoutFrom(process.env.JARELA_CODEX_DEFAULT_TIMEOUT_SECONDS) ?? DEFAULT_TIMEOUT_SECONDS,
    env: apiKey ? { CODEX_API_KEY: apiKey } : {} as Record<string, string>,
  };
}

export function resolveCodexLaunch(bin: string, args: string[], appData = process.env.APPDATA): { command: string; args: string[] } {
  // npm's Windows `codex` command is a .cmd wrapper, which Node cannot
  // execute without a shell. Launch its JavaScript entrypoint via Node so
  // model-provided task text stays isolated in an argument array.
  if (platform() === "win32") {
    const entrypoint = bin === "codex" && appData
      ? path.join(appData, "npm", "node_modules", "@openai", "codex", "bin", "codex.js")
      : /codex\.(?:cmd|ps1)$/i.test(bin)
        ? path.join(path.dirname(bin), "node_modules", "@openai", "codex", "bin", "codex.js")
        : "";
    if (existsSync(entrypoint)) return { command: process.execPath, args: [entrypoint, ...args] };
  }
  return { command: bin, args };
}

export function buildCodexArgs(task: string, model: string | undefined, profile: string | undefined, addDirs: string[] | undefined, sessionId?: string): string[] {
  // codex 0.153.4's `codex exec resume` accepts only its own flag set: it
  // rejects --sandbox, --profile and --add-dir with exit 2 ("unexpected
  // argument"). A resumed thread continues from the recorded session, so
  // only --model and --json (both supported) are forwarded on resume.
  const args = sessionId
    ? ["exec", "resume", sessionId, "--json"]
    : ["exec", "--json", "--sandbox", "workspace-write"];
  if (model) args.push("--model", model);
  if (!sessionId && profile) args.push("--profile", profile);
  if (!sessionId) {
    for (const directory of addDirs ?? []) args.push("--add-dir", directory);
  }
  args.push(task);
  return args;
}

export function resolveCodexWorkspace(requestedCwd: string | undefined, workspaceRoot: string | undefined): string | null {
  return requestedCwd?.trim() || workspaceRoot?.trim() || null;
}

function cappedDiagnostic(value: string): string {
  const compact = value.replace(/\s+/g, " ").trim();
  return compact.length > 500 ? `${compact.slice(0, 497)}...` : compact;
}

function eventDiagnostic(event: { error?: unknown; message?: unknown }): string {
  if (typeof event.error === "string") return cappedDiagnostic(event.error);
  if (typeof event.message === "string") return cappedDiagnostic(event.message);
  return "";
}

function collectCodexOutput(
  child: ChildProcess,
  timeoutMs: number,
  onProgress: (step: string) => void,
  onThreadStarted?: (threadId: string) => void,
  onActivity?: () => void,
): Promise<{ result: string; threadId?: string; steps: string[] }> {
  return new Promise((resolve, reject) => {
    let output = "";
    let stderr = "";
    let terminalDiagnostic = "";
    let finalMessage = "";
    let threadId: string | undefined;
    const steps: string[] = [];
    let timer: NodeJS.Timeout;
    const onTimeout = () => {
      try { child.kill("SIGTERM"); } catch { /* already exited */ }
      reject(new Error(`codex exceeded ${timeoutMs / 1000}s timeout`));
    };
    const rearm = () => { clearTimeout(timer); timer = setTimeout(onTimeout, timeoutMs); };
    timer = setTimeout(onTimeout, timeoutMs);

    child.stdout?.on("data", (buffer: Buffer) => {
      rearm();
      onActivity?.();
      output += buffer.toString();
      const lines = output.split(/\r?\n/);
      output = lines.pop() ?? "";
      for (const line of lines) {
        try {
          const event = JSON.parse(line) as { type?: string; thread_id?: string; error?: unknown; message?: unknown; item?: { type?: string; text?: string; command?: string } };
          if (event.type === "thread.started" && typeof event.thread_id === "string") {
            threadId = event.thread_id;
            onThreadStarted?.(threadId);
          }
          if (event.type === "error" || event.type === "turn.failed") terminalDiagnostic = eventDiagnostic(event);
          if (event.item?.type === "agent_message" && event.item.text) {
            finalMessage = event.item.text;
            const step = `Codex: ${event.item.text.replace(/\s+/g, " ").trim().slice(0, 400)}`;
            steps.push(step);
            onProgress(step);
          }
          if (event.item?.type === "command_execution" && event.item.command) {
            const step = `→ ${event.item.command.slice(0, 200)}`;
            steps.push(step);
            onProgress(step);
          }
        } catch { /* Codex documented JSONL output; ignore malformed diagnostic lines. */ }
      }
    });
    child.stderr?.on("data", (buffer: Buffer) => { rearm(); stderr += buffer.toString(); });
    child.on("error", (error: NodeJS.ErrnoException) => {
      clearTimeout(timer);
      reject(error.code === "ENOENT" ? new Error("codex CLI not found. Install with: npm install -g @openai/codex, then run: codex login") : error);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code !== 0) {
        const diagnostic = terminalDiagnostic || cappedDiagnostic(stderr) || cappedDiagnostic(output);
        return reject(new Error(`codex exited ${code}${diagnostic ? `: ${diagnostic}` : ""}`));
      }
      resolve({ result: finalMessage || output.trim(), threadId, steps });
    });
  });
}

function projectKey(cwd: string, feature?: string): string {
  return feature?.trim() ? `${cwd}::${feature.trim()}` : cwd;
}

function outputShape(completed: { result: string; threadId?: string; steps: string[] }, opts: {
  task: string;
  taskName?: string;
  cwd: string;
  model?: string;
  profile?: string;
  addDirs?: string[];
  safetyMode: ReturnType<typeof resolveSafetyMode>;
  resumed: boolean;
  background: boolean;
}) {
  return {
    ok: true,
    result: completed.result || null,
    thread_id: completed.threadId,
    task_name: opts.taskName ?? null,
    cwd: opts.cwd,
    model: opts.model ?? null,
    profile: opts.profile ?? null,
    add_dirs: opts.addDirs ?? [],
    sandbox: "workspace-write",
    safety_mode: opts.safetyMode,
    resumed: opts.resumed,
    transcript: {
      provider: "Codex",
      parent_message: opts.task,
      steps: completed.steps,
      launch: {
        model: opts.model ?? null,
        profile: opts.profile ?? null,
        sandbox: "workspace-write",
        background: opts.background,
      },
    },
  };
}

export const codexDelegateTool = withStreamDefault(tool(
  async ({ task, task_name, cwd: requestedCwd, feature, model, profile, add_dirs, timeout_seconds, fresh, background }, config?: ToolConfig) => {
    const safetyMode = resolveSafetyMode();
    if (safetyMode === "safe") {
      return JSON.stringify({ ok: false, code: "SAFETY_BLOCKED", error: "codex_delegate requires JARELA_TOOL_SAFETY to be at least 'mostly_safe'.", safety_mode: safetyMode });
    }
    const codex = getCodexConfig();
    const workspaceRoot = currentWorkspace(config)?.root;
    const requestedWorkspace = resolveCodexWorkspace(requestedCwd, workspaceRoot);
    if (!requestedWorkspace) {
      return JSON.stringify({
        ok: false,
        code: "WORKSPACE_REQUIRED",
        error: "Codex requires a project workspace. Call workspace_init with the repository path before delegating, or pass cwd explicitly.",
      });
    }
    const { cwd, env } = resolveSubprocessEnv({ cwd: requestedWorkspace, workspaceRoot, env: codex.env });
    const resolvedModel = model ?? codex.model;
    const resolvedProfile = profile ?? codex.profile;
    const resolvedAddDirs = add_dirs ?? codex.addDirs;
    const taskName = clean(task_name);
    const key = projectKey(cwd, feature);
    const priorSession = fresh ? null : getSession(key);
    const args = buildCodexArgs(task, resolvedModel, resolvedProfile, resolvedAddDirs, priorSession ?? undefined);
    const launch = resolveCodexLaunch(codex.bin, args);
    const backgroundJobId = background ? crypto.randomUUID() : null;
    const backgroundJob = backgroundJobId ? jobs.createJob(backgroundJobId, {
      provider: "codex", projectKey: key, sessionId: priorSession ?? "", parentMessage: task, taskName,
      resumed: !!priorSession, launch: { model: resolvedModel ?? null, profile: resolvedProfile ?? null, sandbox: "workspace-write", background: true },
    }, config) : null;
    let child: ChildProcess;
    try {
      child = spawn(launch.command, launch.args, { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
    } catch (error) {
      if (backgroundJobId) jobs.failJob(backgroundJobId, `failed to spawn codex: ${(error as Error).message}`);
      throw new Error(`failed to spawn codex: ${(error as Error).message}`);
    }
    const finish = async (completed: { result: string; threadId?: string; steps: string[] }, isBackground: boolean, jobId?: string) => {
      if (completed.threadId) {
        rememberSession(key, completed.threadId);
        if (jobId) jobs.setJobSession(jobId, completed.threadId);
      }
      return {
        ...outputShape(completed, {
          task, taskName, cwd, model: resolvedModel, profile: resolvedProfile, addDirs: resolvedAddDirs,
          safetyMode, resumed: !!priorSession, background: isBackground,
        }),
        changes: await gitDiffSummary(cwd),
      };
    };

    if (background && backgroundJobId && backgroundJob) {
      const jobId = backgroundJobId;
      const job = backgroundJob;
      job._child = child;
      if (taskName) {
        const label = `▶ ${taskName}`;
        jobs.appendStep(jobId, label);
        reportToolProgress(config, "codex_delegate", label);
      }
      void collectCodexOutput(child, (timeout_seconds ?? codex.timeoutSeconds) * 1000, (step) => {
        jobs.appendStep(jobId, step);
        reportToolProgress(config, "codex_delegate", step);
      }, (threadId) => jobs.setJobSession(jobId, threadId), () => jobs.touchJob(jobId))
        .then((completed) => finish(completed, true, jobId))
        .then((result) => jobs.completeJob(jobId, result))
        .catch((error) => jobs.failJob(jobId, (error as Error).message));
      return JSON.stringify({
        job_id: jobId,
        result_key: job.resultKey,
        status: "running",
        project_key: key,
        session_id: priorSession,
        task_name: taskName ?? null,
        resumed: !!priorSession,
        transcript: { provider: "Codex", parent_message: task, steps: [], launch: job.launch },
      });
    }

    if (taskName) reportToolProgress(config, "codex_delegate", `▶ ${taskName}`);
    const completed = await collectCodexOutput(child, (timeout_seconds ?? codex.timeoutSeconds) * 1000, (step) => reportToolProgress(config, "codex_delegate", step));
    return JSON.stringify(await finish(completed, false));
  },
  {
    name: "codex_delegate",
    description:
      "Delegate a focused coding task to the locally installed OpenAI Codex CLI. Call workspace_init with the target repository before this tool, or pass cwd explicitly; do not use Jarela's install directory as the project workspace. Codex loads its normal user and project configuration, so enabled Codex plugins, skills, MCP servers, and hooks are available to the delegated run under Codex's own approval policies. Codex reuses its local ChatGPT sign-in by default; an optional saved API key is used only for trusted automation. Under JARELA_TOOL_SAFETY=mostly_safe (default) and 'bypass', Codex runs with workspace-write access — matching how a user running the CLI directly would use it; 'safe' refuses the call outright. Use profile only for a pre-existing trusted Codex profile and add_dirs only when the task needs additional writable directories. Returns Codex's final message and a git diff summary; inspect the changes before reporting success.",
    schema: z.object({
      task: z.string().min(1).describe("Self-contained coding task for Codex."),
      task_name: z.string().optional().describe("Short human-readable label for the work (for example 'Fix provider tool clamp'). Echoed in the result and shown first in progress output."),
      cwd: z.string().optional().describe("Target repository directory. Defaults to the active workspace; call workspace_init first when omitted."),
      feature: z.string().optional().describe("Optional sub-session label for parallel work in one workspace."),
      model: z.string().optional().describe("Optional Codex model override."),
      profile: z.string().optional().describe("Optional pre-existing Codex configuration profile."),
      add_dirs: z.array(z.string()).optional().describe("Additional directories Codex may write alongside the workspace."),
      fresh: z.boolean().optional().describe("Start a new Codex session instead of resuming this workspace/feature session."),
      background: z.boolean().optional().describe("Run in the background and return a job id. Agent-owned jobs also return result_key and notify their owner on completion; retrieve encrypted output through tool_result_get."),
      timeout_seconds: z.number().positive().optional().describe("Idle timeout in seconds."),
    }),
  },
), true);

export const codexDelegateStatusTool = tool(
  ({ job_id, last_step_index, action }: { job_id: string; last_step_index?: number; action?: "poll" | "cancel" }, config) => {
    const threadId = config?.configurable?.thread_id;
    if (!jobs.getJobForTool(job_id, "codex", typeof threadId === "string" ? threadId : undefined)) {
      throw new Error(action === "cancel" ? `No running job with id ${job_id}` : `No job found with id ${job_id}`);
    }
    if (action === "cancel") {
      if (!jobs.cancelJob(job_id, "codex")) throw new Error(`No running job with id ${job_id}`);
      return JSON.stringify({ job_id, status: "cancelled" });
    }
    const ownedJob = jobs.getJobForTool(job_id, "codex", typeof threadId === "string" ? threadId : undefined);
    if (ownedJob?.resultKey) return JSON.stringify({ job_id, status: ownedJob.status, result_key: ownedJob.resultKey,
      elapsed_ms: (ownedJob.finishedAt ?? Date.now()) - ownedJob.startedAt, step_count: ownedJob.steps.length,
      next_step_index: ownedJob.steps.length, steps: [], new_steps: [],
      hint: "Owned delegate output is encrypted. Retrieve terminal output with tool_result_get and result_key; status does not prove business-level success." });
    const status = getCodexDelegateJobStatus(job_id, last_step_index);
    if (!status) throw new Error(`No job found with id ${job_id}`);
    return JSON.stringify(status);
  },
  {
    name: "codex_delegate_status",
    description: "Poll or cancel a background codex_delegate job. Agent-owned jobs return bounded status/step counts and result_key; retrieve encrypted output with tool_result_get. Legacy unowned jobs return steps and results. Inspect changes before reporting business-level success; cancellation does not undo external effects.",
    schema: z.object({
      job_id: z.string().describe("Job id returned by a background codex_delegate call."),
      last_step_index: z.number().optional().describe("Previous next_step_index; defaults to zero."),
      action: z.enum(["poll", "cancel"]).optional().describe("Poll by default; cancel terminates the job."),
    }),
  },
);

registerLangChainPackage({ category: "Other", integrationId: INTEGRATION_ID, tools: { execute: [codexDelegateTool, codexDelegateStatusTool] } });