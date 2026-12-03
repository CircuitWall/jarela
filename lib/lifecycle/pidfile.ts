import { existsSync, readFileSync, writeFileSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { getDataDir } from "@/lib/db/data-dir";

const FILENAME = "jarela.pid";

export interface PidFilePayload {
  pid: number;
  startedAt: string;
  version?: string;
}

export interface AcquireResult {
  acquired: boolean;
  path: string;
  existing?: PidFilePayload;
}

function pidFilePath(): string {
  return join(getDataDir(), FILENAME);
}

function readPidFile(path: string): PidFilePayload | null {
  try {
    const raw = readFileSync(path, "utf8").trim();
    if (!raw) return null;
    if (/^\d+$/.test(raw)) return { pid: Number(raw), startedAt: "unknown" };
    const parsed: unknown = JSON.parse(raw);
    const valid = parsed && typeof parsed === "object" && typeof (parsed as { pid?: unknown }).pid === "number";
    return valid ? (parsed as PidFilePayload) : null;
  } catch {
    return null;
  }
}

function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  if (pid === process.pid) return true; // it's us
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

export function acquirePidLock(): AcquireResult {
  const path = pidFilePath();

  if (existsSync(path)) {
    const existing = readPidFile(path);
    if (existing && existing.pid !== process.pid && isProcessAlive(existing.pid)) {
      return { acquired: false, path, existing };
    }
  }

  const payload: PidFilePayload = {
    pid: process.pid,
    startedAt: new Date().toISOString(),
    version: process.env.npm_package_version,
  };
  writeFileSync(path, JSON.stringify(payload, null, 2), "utf8");
  return { acquired: true, path };
}

export function releasePidLock(): void {
  const path = pidFilePath();
  try {
    if (!existsSync(path)) return;
    const existing = readPidFile(path);
    if (existing && existing.pid !== process.pid) return;
    unlinkSync(path);
  } catch {
    /* best-effort */
  }
}
