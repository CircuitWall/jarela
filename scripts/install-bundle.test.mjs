import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  checkRestore,
  main,
  readMigrationManifest,
  restoreInstall,
  snapshotInstall,
  waitForHealth,
  writeMigrationManifest,
} from "./install-bundle.mjs";
import { readMigrationIds } from "./check-install-migrations.mjs";

const REPO_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));

let root;
let installDir;
let backupDir;
let dbDir;
let dbPath;

function captureIo(overrides = {}) {
  let stdout = "";
  let stderr = "";
  return {
    io: {
      stdout: { write: (chunk) => { stdout += String(chunk); return true; } },
      stderr: { write: (chunk) => { stderr += String(chunk); return true; } },
      env: {},
      platform: "linux",
      home: "/home/tester",
      ...overrides,
    },
    output: () => ({ stdout, stderr }),
  };
}

function makeBundle(dir, { buildId = "build-one", record, manifest, marker = "old" } = {}) {
  mkdirSync(join(dir, ".next"), { recursive: true });
  writeFileSync(join(dir, ".next", "BUILD_ID"), `${buildId}\n`, "utf8");
  writeFileSync(join(dir, "marker.txt"), marker, "utf8");
  const completeRecord = record ?? {
    state: "complete",
    commit: "abc1234",
    buildId,
    sourceBuildId: buildId,
    installedAt: "2026-12-18T00:00:00.000Z",
    error: null,
  };
  writeFileSync(join(dir, "install.json"), JSON.stringify(completeRecord), "utf8");
  if (manifest !== null) {
    writeFileSync(
      join(dir, "install-migrations.json"),
      JSON.stringify({ format: 1, migrations: manifest ?? ["3.0.0-baseline"] }),
      "utf8",
    );
  }
}

function createDb(ids = [], { table = true } = {}) {
  mkdirSync(dbDir, { recursive: true });
  const db = new DatabaseSync(dbPath);
  try {
    if (table) {
      db.exec("CREATE TABLE jarela_migrations (id TEXT PRIMARY KEY NOT NULL, applied_at TEXT NOT NULL)");
      const insert = db.prepare("INSERT INTO jarela_migrations (id, applied_at) VALUES (?, ?)");
      for (const id of ids) insert.run(id, "2026-12-18T00:00:00.000Z");
    } else {
      db.exec("CREATE TABLE threads (id TEXT PRIMARY KEY)");
    }
  } finally {
    db.close();
  }
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "jarela-install-bundle-"));
  installDir = join(root, "Jarela");
  backupDir = join(root, "Jarela.previous");
  dbDir = join(root, "data");
  dbPath = join(dbDir, "jarela.db");
});

afterEach(() => {
  try { rmSync(root, { recursive: true, force: true }); } catch { /* best effort */ }
});

describe("migration manifest", () => {
  it("writes every migration ID from the real migrations source", () => {
    const outFile = join(root, "install-migrations.json");
    const result = writeMigrationManifest({ repoRoot: REPO_ROOT, outFile });
    expect(result.migrations).toEqual(readMigrationIds(REPO_ROOT));
    const parsed = JSON.parse(readFileSync(outFile, "utf8"));
    expect(parsed.format).toBe(1);
    expect(parsed.migrations).toEqual(readMigrationIds(REPO_ROOT));
    expect(readMigrationManifest(root)).toEqual(readMigrationIds(REPO_ROOT));
  });

  it("rejects missing or malformed manifests", () => {
    expect(() => readMigrationManifest(root)).toThrow(/missing install-migrations\.json/);
    writeFileSync(join(root, "install-migrations.json"), "{not json", "utf8");
    expect(() => readMigrationManifest(root)).toThrow(/cannot parse/);
    writeFileSync(join(root, "install-migrations.json"), JSON.stringify({ format: 1, migrations: [""] }), "utf8");
    expect(() => readMigrationManifest(root)).toThrow(/invalid shape/);
  });
});

describe("snapshotInstall", () => {
  it("reports no-install when the install directory has no built bundle", () => {
    mkdirSync(installDir, { recursive: true });
    expect(snapshotInstall({ installDir, backupDir })).toEqual({ status: "no-install" });
  });

  it("copies the installed bundle to the previous backup and replaces an older backup", () => {
    makeBundle(installDir, { buildId: "build-new", marker: "new" });
    makeBundle(backupDir, { buildId: "build-older", marker: "older" });
    const result = snapshotInstall({ installDir, backupDir });
    expect(result).toEqual({ status: "snapshotted", buildId: "build-new" });
    expect(readFileSync(join(backupDir, "marker.txt"), "utf8")).toBe("new");
    expect(readFileSync(join(backupDir, ".next", "BUILD_ID"), "utf8").trim()).toBe("build-new");
  });

  it("refuses overlapping install and backup directories", () => {
    expect(() => snapshotInstall({ installDir, backupDir: join(installDir, "previous") }))
      .toThrow(/separate directories/);
  });
});

describe("checkRestore", () => {
  it("rejects a missing backup or missing manifest", () => {
    expect(checkRestore({ backupDir, dbDir }).status).toBe("no-backup");
    makeBundle(backupDir, { manifest: null });
    const result = checkRestore({ backupDir, dbDir });
    expect(result.status).toBe("invalid");
    expect(result.error).toMatch(/install-migrations\.json/);
  });

  it("accepts a complete bundle whose migrations cover the database", () => {
    makeBundle(backupDir, { buildId: "build-prev", manifest: ["3.0.0-baseline", "3.17.0-push-subscriptions"] });
    createDb(["3.0.0-baseline", "3.17.0-push-subscriptions"]);
    const result = checkRestore({ backupDir, dbDir });
    expect(result.status).toBe("ok");
    expect(result.buildId).toBe("build-prev");
    expect(result.record.buildId).toBe("build-prev");
  });

  it("accepts a snapshot taken after install begin by restoring the previous complete record", () => {
    makeBundle(backupDir, {
      buildId: "build-prev",
      record: {
        state: "installing",
        buildId: null,
        previous: { state: "complete", commit: "prev111", buildId: "build-prev", error: null },
      },
    });
    const result = checkRestore({ backupDir, dbDir });
    expect(result.status).toBe("ok");
    expect(result.record).toMatchObject({ state: "complete", commit: "prev111", buildId: "build-prev" });
  });

  it("rejects an older bundle that does not know an applied migration", () => {
    makeBundle(backupDir, { buildId: "build-prev", manifest: ["3.0.0-baseline"] });
    createDb(["3.0.0-baseline", "3.17.0-push-subscriptions"]);
    const result = checkRestore({ backupDir, dbDir });
    expect(result.status).toBe("unknown");
    expect(result.unknown).toEqual(["3.17.0-push-subscriptions"]);
  });

  it("accepts a missing database or a database without a migrations table", () => {
    makeBundle(backupDir, { manifest: ["3.0.0-baseline"] });
    expect(checkRestore({ backupDir, dbDir }).status).toBe("ok");
    createDb([], { table: false });
    expect(checkRestore({ backupDir, dbDir }).status).toBe("ok");
  });

  it("returns error for a corrupt database", () => {
    makeBundle(backupDir, { manifest: ["3.0.0-baseline"] });
    mkdirSync(dbDir, { recursive: true });
    writeFileSync(dbPath, "not a sqlite database", "utf8");
    const result = checkRestore({ backupDir, dbDir });
    expect(result.status).toBe("error");
    expect(result.error).toBeTruthy();
  });
});

describe("restoreInstall", () => {
  it("replaces the failed install with the previous bundle and restores its complete record", () => {
    makeBundle(backupDir, {
      buildId: "build-prev",
      marker: "previous",
      record: {
        state: "installing",
        commit: "attempt",
        buildId: null,
        previous: { state: "complete", commit: "prev111", buildId: "build-prev", error: null },
      },
    });
    makeBundle(installDir, { buildId: "build-bad", marker: "bad" });
    writeFileSync(join(installDir, "stale.txt"), "stale", "utf8");
    createDb(["3.0.0-baseline"]);
    const result = restoreInstall({ installDir, backupDir, dbDir });
    expect(result.status).toBe("restored");
    expect(result.buildId).toBe("build-prev");
    expect(readFileSync(join(installDir, "marker.txt"), "utf8")).toBe("previous");
    expect(readdirSync(installDir)).not.toContain("stale.txt");
    const record = JSON.parse(readFileSync(join(installDir, "install.json"), "utf8"));
    expect(record).toMatchObject({ state: "complete", commit: "prev111", buildId: "build-prev" });
    expect(record.previous).toBeUndefined();
  });

  it("does not touch the failed install when the previous bundle is incompatible", () => {
    makeBundle(backupDir, { buildId: "build-prev", manifest: ["3.0.0-baseline"] });
    makeBundle(installDir, { buildId: "build-bad", marker: "bad" });
    createDb(["3.0.0-baseline", "3.17.0-push-subscriptions"]);
    const result = restoreInstall({ installDir, backupDir, dbDir });
    expect(result.status).toBe("unknown");
    expect(readFileSync(join(installDir, "marker.txt"), "utf8")).toBe("bad");
    expect(readFileSync(join(installDir, ".next", "BUILD_ID"), "utf8").trim()).toBe("build-bad");
  });

  it("rejects overlapping install and backup directories", () => {
    expect(() => restoreInstall({ installDir, backupDir: join(installDir, "previous"), dbDir }))
      .toThrow(/separate directories/);
  });
});

describe("waitForHealth", () => {
  it("returns healthy when status is ok and the build id matches", async () => {
    const fetchImpl = async () => ({ ok: true, json: async () => ({ status: "ok", build_id: "build-one" }) });
    const result = await waitForHealth({ buildId: "build-one", timeoutMs: 100, intervalMs: 5, fetchImpl });
    expect(result.status).toBe("healthy");
    expect(result.body.build_id).toBe("build-one");
  });

  it("retries until the expected build becomes healthy", async () => {
    let calls = 0;
    const fetchImpl = async () => {
      calls += 1;
      return { ok: true, json: async () => ({ status: "ok", build_id: calls > 1 ? "build-one" : "build-stale" }) };
    };
    const result = await waitForHealth({ buildId: "build-one", timeoutMs: 200, intervalMs: 10, fetchImpl });
    expect(result.status).toBe("healthy");
    expect(calls).toBeGreaterThan(1);
  });

  it("times out with the last error when health never matches", async () => {
    const fetchImpl = async () => ({ ok: true, json: async () => ({ status: "ok", build_id: "other" }) });
    const result = await waitForHealth({ buildId: "build-one", timeoutMs: 20, intervalMs: 5, fetchImpl });
    expect(result.status).toBe("timeout");
    expect(result.error).toContain("unexpected build_id other");
  });
});

describe("main", () => {
  it("prints help on stdout and exits 0", async () => {
    const { io, output } = captureIo();
    expect(await main(["--help"], io)).toBe(0);
    expect(output().stdout).toContain("install-bundle.mjs");
    expect(output().stdout).toContain("Exit codes:");
    expect(output().stderr).toBe("");
  });

  it("rejects unknown arguments on stderr with clean stdout", async () => {
    const { io, output } = captureIo();
    expect(await main(["wait-health", "--bogus", "1"], io)).toBe(2);
    expect(output().stdout).toBe("");
    expect(output().stderr).toContain("[install-bundle] unknown argument: --bogus");
  });

  it("writes a manifest through the CLI", async () => {
    const outFile = join(root, "install-migrations.json");
    const { io, output } = captureIo();
    expect(await main(["write-manifest", "--repo", REPO_ROOT, "--out", outFile], io)).toBe(0);
    expect(output().stdout).toBe("");
    expect(output().stderr).toContain("[install-bundle] wrote");
    expect(readMigrationManifest(root)).toEqual(readMigrationIds(REPO_ROOT));
  });

  it("exits 1 with guidance when a restore is incompatible", async () => {
    makeBundle(backupDir, { buildId: "build-prev", manifest: ["3.0.0-baseline"] });
    createDb(["3.17.0-push-subscriptions"]);
    const { io, output } = captureIo();
    expect(await main([
      "restore", "--install-dir", installDir, "--backup-dir", backupDir, "--db-dir", dbDir,
    ], io)).toBe(1);
    expect(output().stdout).toBe("");
    expect(output().stderr).toContain("unknown migrations: 3.17.0-push-subscriptions");
    expect(output().stderr).toContain("compatible newer build");
  });
});
