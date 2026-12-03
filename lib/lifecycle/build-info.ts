import { readFileSync } from "node:fs";
import { join } from "node:path";

export interface InstallRecord {
  commit: string | null;
  installedAt: string | null;
  buildId: string | null;
}

export interface RunningBuildIdentity {
  buildId: string | null;
  commit: string | null;
  installedAt: string | null;
  processStartedAt: string;
}

interface BuildIdentityGlobals {
  captured: RunningBuildIdentity | null;
}

function globals(): BuildIdentityGlobals {
  const g = globalThis as unknown as { __jarelaBuildIdentity?: BuildIdentityGlobals };
  g.__jarelaBuildIdentity ??= { captured: null };
  return g.__jarelaBuildIdentity;
}

function readText(path: string): string | null {
  try {
    const value = readFileSync(path, "utf8").trim();
    return value.length > 0 ? value : null;
  } catch {
    return null; // absent or unreadable — unknown identity, not an error
  }
}

export function readBundleBuildId(root: string): string | null {
  return readText(join(root, ".next", "BUILD_ID"));
}

export function readInstallRecord(root: string): InstallRecord {
  let parsed: Record<string, unknown> = {};
  try {
    parsed = JSON.parse(readText(join(root, "install.json")) ?? "{}") as Record<string, unknown>;
  } catch {
    // Unreadable record: every field is unknown.
  }
  const text = (value: unknown) => (typeof value === "string" ? value : null);
  return { commit: text(parsed.commit), installedAt: text(parsed.installedAt), buildId: text(parsed.buildId) };
}

export function captureBuildIdentity(root: string = process.cwd(), now: number = Date.now()): RunningBuildIdentity {
  const g = globals();
  if (g.captured) return { ...g.captured };
  const record = readInstallRecord(root);
  g.captured = {
    buildId: readBundleBuildId(root) ?? record.buildId,
    commit: record.commit,
    installedAt: record.installedAt,
    processStartedAt: new Date(now - process.uptime() * 1000).toISOString(),
  };
  return { ...g.captured };
}

export function getRunningBuildIdentity(): RunningBuildIdentity {
  return captureBuildIdentity();
}

export function getInstalledBuildRecord(root: string = process.cwd()): InstallRecord {
  const record = readInstallRecord(root);
  return { ...record, buildId: readBundleBuildId(root) ?? record.buildId };
}

export function __resetBuildIdentityForTests(): void {
  globals().captured = null;
}
