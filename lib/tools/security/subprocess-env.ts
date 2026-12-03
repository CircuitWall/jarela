import { spawnSync } from "node:child_process";
import { platform, homedir } from "node:os";
import { getInjectedSubprocessEnv } from "@/lib/env/allowlist";

let resolvedUserPath: string | null = null;
let pathProbed = false;

let fullShellEnv: Record<string, string> = {};

export function setFullShellEnv(vars: Record<string, string>): void {
  fullShellEnv = vars;
}

export function getFullShellEnv(): Record<string, string> {
  return fullShellEnv;
}

function getUserShellPath(): string {
  if (pathProbed) return resolvedUserPath ?? process.env.PATH ?? "";
  pathProbed = true;

  if (platform() === "win32") {
    resolvedUserPath = process.env.PATH ?? "";
    return resolvedUserPath;
  }

  const shell = process.env.SHELL || "/bin/sh";
  try {
    const result = spawnSync(shell, ["-ic", "echo $PATH"], {
      encoding: "utf8",
      timeout: 4_000,
      stdio: ["pipe", "pipe", "pipe"],
      env: { ...process.env, HOME: homedir(), TERM: "dumb" },
    });
    if (result.error) throw result.error;
    const out = (result.stdout ?? "").trim();
    const lines = out.split("\n").map((l) => l.trim()).filter(Boolean);
    const pathLine = lines[lines.length - 1] ?? "";
    if (pathLine.includes("/")) {
      resolvedUserPath = pathLine;
      return pathLine;
    }
  } catch {
    // Probe failed — fall through to process.env.PATH
  }

  resolvedUserPath = process.env.PATH ?? "";
  return resolvedUserPath;
}

function buildMergedPath(): string {
  const loginPath = getUserShellPath();
  const processPath = process.env.PATH ?? "";
  if (!loginPath || loginPath === processPath) return processPath;
  const seen = new Set<string>();
  const merged: string[] = [];
  const sep = platform() === "win32" ? ";" : ":";
  for (const seg of [...loginPath.split(sep), ...processPath.split(sep)]) {
    if (seg && !seen.has(seg)) { seen.add(seg); merged.push(seg); }
  }
  return merged.join(sep);
}

export interface SubprocessEnvOptions {
  cwd?: string;
  env?: Record<string, string>;
  workspaceRoot?: string;
}

export function resolveSubprocessEnv(options: SubprocessEnvOptions): { cwd: string; env: NodeJS.ProcessEnv } {
  const cwd = options.cwd?.trim() ? options.cwd : options.workspaceRoot ?? process.cwd();
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    ...fullShellEnv,
    PATH: buildMergedPath(),
    ...getInjectedSubprocessEnv(),
    ...options.env,
  };
  return { cwd, env };
}
