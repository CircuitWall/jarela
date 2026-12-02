/**
 * Build identity for the running process versus the bundle currently on
 * disk.
 *
 * A Next.js production build writes `.next/BUILD_ID`, and the installer
 * copies the standalone bundle (including that file) into the install
 * directory. `install.json` records the source commit and install time.
 *
 * The running identity is captured once, when the process boots (the
 * instrumentation hook) so that replacing the files on disk from a
 * reinstall does not silently rewrite what this process claims to be
 * running. The installed record is read live, which is what lets the UI
 * detect "old process still serving while a new build is installed".
 */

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
  /** ISO 8601 timestamp of when this process started. */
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

/** BUILD_ID of the bundle on disk at `root` (the standalone install root). */
export function readBundleBuildId(root: string): string | null {
  return readText(join(root, ".next", "BUILD_ID"));
}

/** The installer's record at `root`, with nulls for anything unreadable. */
export function readInstallRecord(root: string): InstallRecord {
  const raw = readText(join(root, "install.json"));
  if (!raw) return { commit: null, installedAt: null, buildId: null };
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    return {
      commit: typeof parsed.commit === "string" ? parsed.commit : null,
      installedAt: typeof parsed.installedAt === "string" ? parsed.installedAt : null,
      buildId: typeof parsed.buildId === "string" ? parsed.buildId : null,
    };
  } catch {
    return { commit: null, installedAt: null, buildId: null };
  }
}

/**
 * Capture the identity of the bundle this process booted from. Idempotent:
 * the first capture wins so a later reinstall cannot change the answer for
 * the lifetime of the process. Returns a copy.
 */
export function captureBuildIdentity(
  root: string = process.cwd(),
  now: number = Date.now(),
): RunningBuildIdentity {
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

/** The captured running identity, capturing lazily if the boot hook did not. */
export function getRunningBuildIdentity(): RunningBuildIdentity {
  return captureBuildIdentity();
}

/**
 * The build currently installed on disk, read live. `buildId` prefers the
 * bundle's own BUILD_ID over the installer record so a partially copied
 * bundle is visible as such.
 */
export function getInstalledBuildRecord(root: string = process.cwd()): InstallRecord {
  const record = readInstallRecord(root);
  return { ...record, buildId: readBundleBuildId(root) ?? record.buildId };
}

/** Test seam: let a later capture observe a new root. */
export function __resetBuildIdentityForTests(): void {
  globals().captured = null;
}
