// Cross-platform discovery of the user's FULL shell-defined environment.
// A macOS LaunchAgent or Linux systemd user unit never runs a login shell,
// so it misses vars from `.zshrc`/`.bashrc`; on Windows, `$PROFILE`-only vars
// are likewise invisible while User-scope registry vars are inherited.
//
//   - macOS / Linux: `$SHELL -ic 'env -0'`, sentinel-framed and
//     NUL-separated so rc echo / multi-line values can't poison the parser.
//   - Windows: read the User-scope block via
//     `[Environment]::GetEnvironmentVariables('User')`.
//
// Falls back to `process.env`; a hard 4 s timeout per probe keeps a hung
// shell from stalling startup.

import { spawn } from "node:child_process";
import { platform } from "node:os";

export type DiscoverySource =
  | "process"
  | "shell-rc"
  | "windows-registry"
  | "unavailable";

export interface DiscoveredEnv {
  values: Record<string, string>;
  source: DiscoverySource;
  /** Path to the shell that ran (unix), or "powershell" on Windows. */
  shell: string | null;
  warnings: string[];
  /** Probe wall-time in ms — useful for telemetry / debugging. */
  elapsed_ms: number;
}

const TIMEOUT_MS = 4000;
const SENTINEL_OPEN = "__JARELA_ENV_BEGIN__";
const SENTINEL_CLOSE = "__JARELA_ENV_END__";

/**
 * Discover the FULL shell environment — every var the user's interactive
 * shell exports, not just an allowlisted subset. Used to seed subprocess
 * env for every child process Jarela spawns (see
 * lib/tools/security/subprocess-env.ts, lib/mcp/client.ts) so tools, MCP servers,
 * and terminal sessions see the same environment a real terminal would.
 */
export async function discoverAllShellEnv(): Promise<DiscoveredEnv> {
  const t0 = Date.now();
  const warnings: string[] = [];

  const fromProcess: Record<string, string> = {};
  for (const [name, value] of Object.entries(process.env)) {
    if (value && value.trim()) fromProcess[name] = value.trim();
  }

  if (platform() === "win32") {
    const reg = await queryWindowsUserEnvAll().catch((e: unknown): null => {
      warnings.push(`windows registry probe failed: ${String(e)}`);
      return null;
    });
    if (reg && Object.keys(reg).length > 0) {
      // Registry wins: it is the current truth, while process.env is frozen
      // at spawn time. This is what makes credential rotation work.
      return {
        values: { ...fromProcess, ...reg },
        source: "windows-registry",
        shell: "powershell",
        warnings,
        elapsed_ms: Date.now() - t0,
      };
    }
    return { values: fromProcess, source: "process", shell: null, warnings, elapsed_ms: Date.now() - t0 };
  }

  const shell = process.env.SHELL || "/bin/sh";
  const fromShell = await queryUnixShellEnvAll(shell).catch((e: unknown): null => {
    warnings.push(`shell rc probe (${shell}) failed: ${String(e)}`);
    return null;
  });
  if (fromShell && Object.keys(fromShell).length > 0) {
    return {
      values: { ...fromProcess, ...fromShell },
      source: "shell-rc",
      shell,
      warnings,
      elapsed_ms: Date.now() - t0,
    };
  }
  return { values: fromProcess, source: "process", shell, warnings, elapsed_ms: Date.now() - t0 };
}

/** Full, unfiltered shell env dump via `env -0` (NUL-separated — safe for values containing `=` or newlines). */
function queryUnixShellEnvAll(shell: string): Promise<Record<string, string>> {
  return new Promise((resolve, reject) => {
    const script = `printf '${SENTINEL_OPEN}'; env -0; printf '${SENTINEL_CLOSE}'`;
    const child = spawn(shell, ["-ic", script], {
      env: { ...process.env, PS1: "", PROMPT: "", HISTFILE: "/dev/null" },
      stdio: ["ignore", "pipe", "ignore"],
    });
    let stdout = "";
    const t = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error("timeout"));
    }, TIMEOUT_MS);
    child.stdout.on("data", (b: Buffer) => {
      stdout += b.toString("utf8");
    });
    child.on("close", (code: number | null) => {
      clearTimeout(t);
      const parsed = parseFullEnvBlock(stdout);
      if (code !== 0 && code !== null && Object.keys(parsed).length === 0) {
        return reject(new Error(`shell exited ${code} with no parseable output`));
      }
      resolve(parsed);
    });
    child.on("error", (e: Error) => {
      clearTimeout(t);
      reject(e);
    });
  });
}

/** Parse a sentinel-framed `env -0` dump into a name -> value map. */
function parseFullEnvBlock(stream: string): Record<string, string> {
  const start = stream.indexOf(SENTINEL_OPEN);
  const end = stream.indexOf(SENTINEL_CLOSE);
  if (start < 0 || end < 0 || end <= start) return {};
  const body = stream.slice(start + SENTINEL_OPEN.length, end);
  const out: Record<string, string> = {};
  for (const entry of body.split("\0")) {
    if (!entry) continue;
    const eq = entry.indexOf("=");
    if (eq <= 0) continue;
    const name = entry.slice(0, eq);
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) continue;
    const value = entry.slice(eq + 1);
    if (value) out[name] = value;
  }
  return out;
}

async function queryWindowsUserEnvAll(): Promise<Record<string, string>> {
  // Prefer PowerShell 7+ (pwsh), fall back to the always-present 5.1.
  try {
    return await runWindowsProbeAll("pwsh.exe");
  } catch {
    return await runWindowsProbeAll("powershell.exe");
  }
}

function runWindowsProbeAll(exe: string): Promise<Record<string, string>> {
  return new Promise((resolve, reject) => {
    // Force UTF-8 stdout: PowerShell 5.1 defaults to UTF-16 LE, which would
    // garble the sentinel parser (a no-op on pwsh 7+).
    const script =
      `[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; ` +
      `$vars = [Environment]::GetEnvironmentVariables('User'); ` +
      `foreach ($k in $vars.Keys) { ` +
      `  Write-Output ('${SENTINEL_OPEN}' + $k + '=' + $vars[$k] + '${SENTINEL_CLOSE}') ` +
      `}`;
    const child = spawn(
      exe,
      ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", script],
      { stdio: ["ignore", "pipe", "ignore"], windowsHide: true },
    );
    let stdout = "";
    const t = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error("timeout"));
    }, TIMEOUT_MS);
    child.stdout.on("data", (b: Buffer) => {
      stdout += b.toString("utf8");
    });
    child.on("close", (code: number | null) => {
      clearTimeout(t);
      if (code !== 0 && code !== null) return reject(new Error(`${exe} exited ${code}`));
      resolve(parseSentinelEntries(stdout));
    });
    child.on("error", (e: Error) => {
      clearTimeout(t);
      reject(e);
    });
  });
}

/**
 * Pull `__OPEN__NAME=VALUE__CLOSE__` segments out of a stream, ignoring
 * everything else. Tolerates banner/log noise and partial reads.
 */
function parseSentinelEntries(stream: string): Record<string, string> {
  const out: Record<string, string> = {};
  const parts = stream.split(SENTINEL_OPEN);
  for (let i = 1; i < parts.length; i += 1) {
    const seg = parts[i];
    const end = seg.indexOf(SENTINEL_CLOSE);
    if (end < 0) continue;
    const body = seg.slice(0, end);
    const eq = body.indexOf("=");
    if (eq <= 0) continue;
    const name = body.slice(0, eq);
    const value = body.slice(eq + 1).trim();
    if (value) out[name] = value;
  }
  return out;
}
