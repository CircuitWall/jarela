// POST runs `npm i -g` in a child (202); on success the process exits for its supervisor to
// relaunch the new bundle, on failure it stays up so the banner can show the log.

import { existsSync } from "node:fs";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { NextResponse } from "next/server";
import { errorResponse } from "@/lib/api/responses";

export const dynamic = "force-dynamic";

const PACKAGE_NAME = "@circuitwall/jarela";
const REPO = "CircuitWall/jarela";
const MAX_LINES = 200;
const RESTART_DELAY_MS = 1500;
// A stalled install must not pin the job in "running" forever.
const INSTALL_TIMEOUT_MS = 15 * 60 * 1000;

type UpdateState =
  | { state: "idle" }
  | { state: "running"; startedAt: number; lines: string[] }
  | { state: "completed"; startedAt: number; finishedAt: number; lines: string[]; willExitAt: number }
  | { state: "failed"; startedAt: number; finishedAt: number; lines: string[]; exitCode: number };

// One Node process runs under the supervisor, so this is the only writer.
let current: UpdateState = { state: "idle" };

function buildCommand(): { cmd: string; args: string[] } | { error: string } {
  if (existsSync(join(process.cwd(), ".git"))) {
    return { error: "Self-update is disabled for source checkouts. Run `git pull && npm i && npm run build` manually." };
  }
  const mainChannel = (process.env.JARELA_UPDATE_CHANNEL ?? "").trim().toLowerCase() === "main";
  return { cmd: "npm", args: ["i", "-g", mainChannel ? `github:${REPO}#main` : `${PACKAGE_NAME}@latest`] };
}

function appendLine(buf: string[], chunk: Buffer): void {
  for (const raw of chunk.toString("utf8").split(/\r?\n/)) {
    const line = raw.trimEnd();
    if (!line) continue;
    buf.push(line);
    if (buf.length > MAX_LINES) buf.splice(0, buf.length - MAX_LINES);
  }
}

export function GET() {
  return NextResponse.json(current);
}

export function POST() {
  if (current.state === "running") return NextResponse.json({ ...current, alreadyRunning: true }, { status: 409 });

  const built = buildCommand();
  if ("error" in built) return errorResponse(built.error, 400);

  const startedAt = Date.now();
  const lines: string[] = [];
  current = { state: "running", startedAt, lines };

  console.warn(`[update/apply] starting: ${built.cmd} ${built.args.join(" ")}`);

  const child = spawn(built.cmd, built.args, { cwd: process.cwd(), shell: process.platform === "win32", stdio: ["ignore", "pipe", "pipe"], env: process.env });
  child.stdout?.on("data", (b: Buffer) => appendLine(lines, b));
  child.stderr?.on("data", (b: Buffer) => appendLine(lines, b));
  child.on("error", (err) => appendLine(lines, Buffer.from(`spawn error: ${err.message}`)));

  const killTimer = setTimeout(() => {
    if (child.exitCode !== null) return;
    appendLine(lines, Buffer.from(`update killed after ${INSTALL_TIMEOUT_MS / 1000}s (timeout)`));
    try { child.kill("SIGTERM"); } catch { /* already gone */ }
    setTimeout(() => {
      if (child.exitCode === null) {
        try { child.kill("SIGKILL"); } catch { /* gone */ }
      }
    }, 5000).unref?.();
  }, INSTALL_TIMEOUT_MS);
  killTimer.unref?.();

  child.on("exit", (code) => {
    clearTimeout(killTimer);
    const finishedAt = Date.now();
    if (code === 0) {
      const willExitAt = finishedAt + RESTART_DELAY_MS;
      current = { state: "completed", startedAt, finishedAt, lines, willExitAt };
      console.warn(`[update/apply] install succeeded; exiting in ${RESTART_DELAY_MS}ms for supervisor restart`);
      setTimeout(() => {
        console.warn("[update/apply] exit(0) — supervisor should relaunch");
        process.exit(0);
      }, RESTART_DELAY_MS).unref?.();
    } else {
      current = { state: "failed", startedAt, finishedAt, lines, exitCode: code ?? 1 };
      console.error(`[update/apply] install failed (exit ${code})`);
    }
  });

  return NextResponse.json({ ...current, accepted: true }, { status: 202 });
}
