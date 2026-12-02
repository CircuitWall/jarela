import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  beginRecord,
  completeRecord,
  failRecord,
  readRecord,
  run,
  verifyBuildIds,
} from "./install-record.mjs";

let dir;

function writeExisting(value) {
  writeFileSync(join(dir, "install.json"), typeof value === "string" ? value : JSON.stringify(value));
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "jarela-install-record-"));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("beginRecord", () => {
  it("marks the install started and clears any installed identity", () => {
    writeExisting({
      installedAt: "2026-12-02T06:37:51+01:00",
      commit: "3d728f4a4",
      buildId: "old-build",
      sourceRepo: "/repo",
      node: "/node",
      port: 4312,
      dbDir: "/data",
    });

    const record = beginRecord({
      installDir: dir,
      commit: "abc1234-dirty",
      sourceRepo: "/repo",
      node: "/node",
      port: 4312,
      dbDir: "/data",
    });

    expect(record.state).toBe("installing");
    expect(record.commit).toBe("abc1234-dirty");
    expect(record.installedAt).toBeNull();
    expect(record.buildId).toBeNull();
    expect(record.finishedAt).toBeNull();
    expect(typeof record.startedAt).toBe("string");
    expect(record.previous.commit).toBe("3d728f4a4");
    expect(record.previous.buildId).toBe("old-build");
    expect(readRecord(dir)).toEqual(record);
  });

  it("keeps the original start time and prior record across a handoff re-run", () => {
    const first = beginRecord({
      installDir: dir,
      commit: "abc1234",
      handedOff: true,
    });
    const second = beginRecord({
      installDir: dir,
      commit: "abc1234",
    });

    expect(second.startedAt).toBe(first.startedAt);
    expect(second.previous).toBeNull();
    expect(second.handedOff).toBeUndefined();
  });

  it("survives a malformed previous record", () => {
    writeExisting("{not json");

    const record = beginRecord({ installDir: dir, commit: "abc1234" });

    expect(record.state).toBe("installing");
    expect(record.previous).toBeNull();
  });
});

describe("completeRecord", () => {
  it("records the verified installed bundle and preserves the prior install", () => {
    writeExisting({ state: "complete", commit: "old", installedAt: "then", buildId: "old-build" });
    beginRecord({ installDir: dir, commit: "abc1234" });

    const record = completeRecord({
      installDir: dir,
      commit: "abc1234",
      buildId: "new-build",
      sourceBuildId: "new-build",
    });

    expect(record.state).toBe("complete");
    expect(record.commit).toBe("abc1234");
    expect(record.buildId).toBe("new-build");
    expect(record.sourceBuildId).toBe("new-build");
    expect(typeof record.installedAt).toBe("string");
    expect(record.finishedAt).toBe(record.installedAt);
    expect(record.error).toBeNull();
    expect(record.previous.commit).toBe("old");
  });
});

describe("failRecord", () => {
  it("leaves a terminal failed state with the error and no installed identity", () => {
    beginRecord({ installDir: dir, commit: "abc1234" });

    const record = failRecord({ installDir: dir, error: "copy failed" });

    expect(record.state).toBe("failed");
    expect(record.error).toBe("copy failed");
    expect(record.installedAt).toBeNull();
    expect(record.buildId).toBeNull();
    expect(record.commit).toBe("abc1234");
    expect(typeof record.finishedAt).toBe("string");
  });

  it("writes a failed record even when no begin record exists", () => {
    const record = failRecord({ installDir: dir, error: "precondition failed" });

    expect(record.state).toBe("failed");
    expect(record.error).toBe("precondition failed");
    expect(record.commit).toBeNull();
  });
});

describe("verifyBuildIds", () => {
  it("accepts matching non-empty ids", () => {
    expect(verifyBuildIds({ sourceBuildId: "abc", installedBuildId: "abc" })).toEqual({
      ok: true,
      message: "build id verified: abc",
    });
  });

  it("rejects a mismatch", () => {
    const result = verifyBuildIds({ sourceBuildId: "abc", installedBuildId: "def" });
    expect(result.ok).toBe(false);
    expect(result.message).toContain("abc");
    expect(result.message).toContain("def");
  });

  it("rejects a missing id", () => {
    expect(verifyBuildIds({ sourceBuildId: "abc", installedBuildId: null }).ok).toBe(false);
    expect(verifyBuildIds({ sourceBuildId: null, installedBuildId: "abc" }).ok).toBe(false);
  });
});

describe("run (CLI contract)", () => {
  it("writes begin and complete through the documented flags", () => {
    expect(run(["begin", "--install-dir", dir, "--commit", "abc", "--handed-off"])).toBe(0);
    expect(readRecord(dir)).toMatchObject({ state: "installing", handedOff: true });

    expect(run([
      "complete",
      "--install-dir", dir,
      "--build-id", "b1",
      "--source-build-id", "b1",
    ])).toBe(0);
    expect(readRecord(dir)).toMatchObject({ state: "complete", buildId: "b1" });
  });

  it("verifies with the flag both installers pass", () => {
    expect(run(["verify", "--source-build-id", "b1", "--installed-build-id", "b1"])).toBe(0);
    expect(run(["verify", "--source-build-id", "b1", "--installed-build-id", "b2"])).toBe(1);
  });

  it("returns the usage exit code for unknown commands or flags", () => {
    expect(run(["nope"])).toBe(2);
    expect(run(["begin", "--install-dir", dir, "--bogus"])).toBe(2);
  });
});

describe("readRecord", () => {
  it("returns null when the record is absent or malformed", () => {
    expect(readRecord(dir)).toBeNull();
    writeExisting("{not json");
    expect(readRecord(dir)).toBeNull();
    expect(readFileSync(join(dir, "install.json"), "utf8")).toBe("{not json");
  });
});
