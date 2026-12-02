import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  __resetBuildIdentityForTests,
  captureBuildIdentity,
  getInstalledBuildRecord,
  readBundleBuildId,
  readInstallRecord,
} from "./build-info";

let root: string;

function writeBundleBuildId(value: string): void {
  mkdirSync(join(root, ".next"), { recursive: true });
  writeFileSync(join(root, ".next", "BUILD_ID"), `${value}\n`);
}

function writeInstallRecord(record: Record<string, unknown>): void {
  writeFileSync(join(root, "install.json"), JSON.stringify(record));
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "jarela-build-info-"));
  __resetBuildIdentityForTests();
});

afterEach(() => {
  vi.restoreAllMocks();
  rmSync(root, { recursive: true, force: true });
});

describe("readBundleBuildId", () => {
  it("reads and trims the BUILD_ID of the bundle on disk", () => {
    writeBundleBuildId("build-abc");
    expect(readBundleBuildId(root)).toBe("build-abc");
  });

  it("returns null when the bundle has no BUILD_ID", () => {
    expect(readBundleBuildId(root)).toBeNull();
  });

  it("returns null when the BUILD_ID file is empty", () => {
    mkdirSync(join(root, ".next"), { recursive: true });
    writeFileSync(join(root, ".next", "BUILD_ID"), "  \n");
    expect(readBundleBuildId(root)).toBeNull();
  });
});

describe("readInstallRecord", () => {
  it("reads the installer's commit, timestamp, and recorded build id", () => {
    writeInstallRecord({
      commit: "3d728f4a4",
      installedAt: "2026-12-02T06:37:51+01:00",
      buildId: "build-abc",
    });
    expect(readInstallRecord(root)).toEqual({
      commit: "3d728f4a4",
      installedAt: "2026-12-02T06:37:51+01:00",
      buildId: "build-abc",
    });
  });

  it("accepts a legacy record without a build id", () => {
    writeInstallRecord({ commit: "3d728f4a4", installedAt: "2026-12-02T06:37:51+01:00" });
    expect(readInstallRecord(root)).toEqual({
      commit: "3d728f4a4",
      installedAt: "2026-12-02T06:37:51+01:00",
      buildId: null,
    });
  });

  it("returns null fields when the record is missing or malformed", () => {
    expect(readInstallRecord(root)).toEqual({ commit: null, installedAt: null, buildId: null });
    writeFileSync(join(root, "install.json"), "{not json");
    expect(readInstallRecord(root)).toEqual({ commit: null, installedAt: null, buildId: null });
  });
});

describe("captureBuildIdentity", () => {
  it("captures the running bundle and install record once", () => {
    writeBundleBuildId("build-running");
    writeInstallRecord({ commit: "abc1234", installedAt: "2026-12-02T06:37:51+01:00" });
    vi.spyOn(process, "uptime").mockReturnValue(5);

    const first = captureBuildIdentity(root, 1_000_000);
    expect(first).toEqual({
      buildId: "build-running",
      commit: "abc1234",
      installedAt: "2026-12-02T06:37:51+01:00",
      processStartedAt: new Date(995_000).toISOString(),
    });

    // A later install replacing the files must not change what this process
    // reports as the build it started from.
    writeBundleBuildId("build-newer");
    writeInstallRecord({ commit: "def5678", installedAt: "2026-12-02T07:00:00Z" });
    expect(captureBuildIdentity(root, 2_000_000)).toEqual(first);
  });

  it("falls back to the install record's build id when the bundle has none", () => {
    writeInstallRecord({ commit: "abc1234", installedAt: null, buildId: "build-from-record" });
    vi.spyOn(process, "uptime").mockReturnValue(1);

    expect(captureBuildIdentity(root, 1_000).buildId).toBe("build-from-record");
  });

  it("reports nulls when neither source exists", () => {
    vi.spyOn(process, "uptime").mockReturnValue(1);

    expect(captureBuildIdentity(root, 1_000)).toEqual({
      buildId: null,
      commit: null,
      installedAt: null,
      processStartedAt: new Date(0).toISOString(),
    });
  });
});

describe("getInstalledBuildRecord", () => {
  it("reflects the build currently on disk, not the captured process identity", () => {
    writeBundleBuildId("build-old");
    writeInstallRecord({ commit: "abc1234", installedAt: "2026-12-02T06:37:51+01:00" });
    vi.spyOn(process, "uptime").mockReturnValue(1);
    captureBuildIdentity(root, 1_000);

    writeBundleBuildId("build-new");
    writeInstallRecord({ commit: "def5678", installedAt: "2026-12-02T07:00:00Z" });

    expect(getInstalledBuildRecord(root)).toEqual({
      buildId: "build-new",
      commit: "def5678",
      installedAt: "2026-12-02T07:00:00Z",
    });
  });
});
