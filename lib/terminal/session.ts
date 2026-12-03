import { spawn, type ChildProcess } from "node:child_process";
import { platform } from "node:os";
import { randomUUID } from "node:crypto";
import { resolveSubprocessEnv } from "@/lib/tools/security/subprocess-env";

const MAX_BUF = 256_000;
const DEFAULT_SHELL = platform() === "win32" ? "powershell.exe" : (process.env.SHELL || "/bin/bash");

function shellBasename(shell: string): string {
  return shell.toLowerCase().replace(/\\/g, "/").split("/").pop() ?? shell.toLowerCase();
}
function isPs(shell: string): boolean {
  const b = shellBasename(shell);
  return b === "powershell.exe" || b === "powershell" || b === "pwsh.exe" || b === "pwsh";
}
function isCmd(shell: string): boolean {
  const b = shellBasename(shell);
  return b === "cmd.exe" || b === "cmd";
}

function clip(s: string, max = MAX_BUF): string {
  return s.length <= max ? s : `[... truncated ...]\n${s.slice(s.length - max)}`;
}

function sentinelLine(uuid: string, shell: string): string {
  if (isPs(shell)) {
    return `Write-Host "##JARELA:${uuid}##$(if ($LASTEXITCODE -ne $null) { $LASTEXITCODE } else { if ($?) { 0 } else { 1 } })##$(Get-Location)##"\n`;
  }
  if (isCmd(shell)) return `echo ##JARELA:${uuid}##%ERRORLEVEL%##%CD%##\r\n`;
  return `echo "##JARELA:${uuid}##$?##$(pwd)##"\n`;
}

export interface ExecResult {
  stdout: string;
  stderr: string;
  exitCode: number | null;
  timedOut: boolean;
  cwd: string;
}

export class TerminalSession {
  readonly sessionId: string;
  readonly shell: string;
  readonly startCwd: string;

  private proc: ChildProcess;
  private outBuf = "";
  private errBuf = "";
  private pendingOut = "";
  private pendingErr = "";
  private _closed = false;
  private _lastActivity = Date.now();
  private _cwd: string; // updated from sentinel after every exec
  private readonly onOutput?: (chunk: string) => void;
  private outputListener: ((chunk: string) => void) | null = null;

  private execChain: Promise<void> = Promise.resolve();

  constructor(opts: {
    sessionId: string;
    shell?: string;
    cwd?: string;
    env?: Record<string, string>;
    workspaceRoot?: string;
    onOutput?: (chunk: string) => void;
  }) {
    this.sessionId = opts.sessionId;
    this.shell = opts.shell ?? DEFAULT_SHELL;
    this.onOutput = opts.onOutput;

    const resolved = resolveSubprocessEnv({ cwd: opts.cwd, env: opts.env, workspaceRoot: opts.workspaceRoot });
    this.startCwd = resolved.cwd;
    this._cwd = resolved.cwd;

    const shellArgs = isPs(this.shell) ? ["-NoLogo", "-NonInteractive"] : [];

    this.proc = spawn(this.shell, shellArgs, { cwd: resolved.cwd, env: resolved.env, stdio: ["pipe", "pipe", "pipe"] });

    if (isPs(this.shell)) {
      this.proc.stdin!.write("$OutputEncoding = [System.Text.Encoding]::UTF8; [Console]::OutputEncoding = [System.Text.Encoding]::UTF8\n");
    }

    this.proc.stdout!.on("data", (chunk: Buffer) => {
      const t = this.onChunk(chunk);
      this.outBuf = clip(this.outBuf + t);
      this.pendingOut += t;
    });
    this.proc.stderr!.on("data", (chunk: Buffer) => {
      const t = this.onChunk(chunk);
      this.errBuf = clip(this.errBuf + t);
      this.pendingErr += t;
    });
    this.proc.on("close", () => { this._closed = true; });
  }

  private onChunk(chunk: Buffer): string {
    const t = chunk.toString("utf8");
    this._lastActivity = Date.now();
    this.emitOutput(t);
    return t;
  }

  private emitOutput(chunk: string): void {
    try { this.onOutput?.(chunk); } catch { /* progress sinks must not break the session */ }
    try { this.outputListener?.(chunk); } catch { /* progress sinks must not break the session */ }
  }

  setOutputListener(fn: ((chunk: string) => void) | null): void {
    this.outputListener = fn;
  }

  exec(command: string, timeoutMs = 60_000): Promise<ExecResult> {
    const result = this.execChain.then(() => this._execImmediate(command, timeoutMs));
    this.execChain = result.then(() => undefined, () => undefined);
    return result;
  }

  private _execImmediate(command: string, timeoutMs: number): Promise<ExecResult> {
    if (this._closed) return Promise.reject(new Error("session is closed"));

    const uuid = randomUUID();

    return new Promise<ExecResult>((resolve) => {
      this.pendingOut = "";
      this.pendingErr = "";

      const sentinel = `##JARELA:${uuid}##`;
      const re = new RegExp(`##JARELA:${uuid}##(\\d+)##(.+)##`);

      const checkInterval = setInterval(() => {
        const m = this.pendingOut.match(re);
        if (!m) return;
        clearInterval(checkInterval);
        clearTimeout(timer);

        const exitCode = parseInt(m[1], 10);
        const capturedCwd = m[2].trim();
        if (capturedCwd) this._cwd = capturedCwd;

        const sentinelStart = this.pendingOut.indexOf(sentinel);
        const stdout = clip(this.pendingOut.slice(0, sentinelStart).trimEnd(), MAX_BUF);
        const stderr = clip(this.pendingErr.trimEnd(), 16_000);

        this.pendingOut = "";
        this.pendingErr = "";

        resolve({ stdout, stderr, exitCode, timedOut: false, cwd: this._cwd });
      }, 10);

      const timer = setTimeout(() => {
        clearInterval(checkInterval);
        const stdout = clip(this.pendingOut.trimEnd());
        const stderr = clip(this.pendingErr.trimEnd(), 16_000);
        resolve({ stdout, stderr, exitCode: null, timedOut: true, cwd: this._cwd });
        this.pendingOut = "";
        this.pendingErr = "";
      }, timeoutMs);

      this.proc.stdin!.write(`${command}\n`);
      this.proc.stdin!.write(sentinelLine(uuid, this.shell));
      this._lastActivity = Date.now();
    });
  }

  send(input: string): void {
    if (this._closed) throw new Error("session is closed");
    this.proc.stdin!.write(input);
    this._lastActivity = Date.now();
  }

  readBuffer(clear = false): string {
    const out = this.outBuf;
    if (clear) { this.outBuf = ""; this.errBuf = ""; }
    return out;
  }

  close(): void {
    if (!this._closed) {
      this._closed = true;
      try { this.proc.kill("SIGTERM"); } catch { /* ignore */ }
    }
  }

  get isDead(): boolean { return this._closed || !this.proc.pid; }
  get idleMs(): number { return Date.now() - this._lastActivity; }
  get pid(): number | undefined { return this.proc.pid; }
  get cwd(): string { return this._cwd; }
}
