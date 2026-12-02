import { describe, expect, it, vi } from "vitest";

const getDb = vi.hoisted(() => vi.fn());
const listAgentConfigs = vi.hoisted(() => vi.fn(() => [{ id: "agent-a" }, { id: "agent-b" }]));
const getMasterKeySource = vi.hoisted(() => vi.fn(() => "keychain"));
const isLoopbackRequest = vi.hoisted(() => vi.fn((req: Request) => new URL(req.url).hostname === "localhost"));
const buildInfo = vi.hoisted(() => {
  type RunningIdentity = {
    buildId: string | null;
    commit: string | null;
    installedAt: string | null;
    processStartedAt: string;
  };
  type InstalledRecord = {
    buildId: string | null;
    commit: string | null;
    installedAt: string | null;
  };
  const running: RunningIdentity = {
    buildId: "running-build-id",
    commit: "running-commit",
    installedAt: "2026-01-02T03:04:05.000Z",
    processStartedAt: "2026-01-02T03:05:00.000Z",
  };
  const installed: InstalledRecord = {
    buildId: "installed-build-id",
    commit: "installed-commit",
    installedAt: "2026-01-03T00:00:00.000Z",
  };
  return {
    running,
    installed,
    getRunningBuildIdentity: vi.fn((): RunningIdentity => running),
    getInstalledBuildRecord: vi.fn((): InstalledRecord => installed),
  };
});
vi.mock("@/lib/db", () => ({ DB_PATH: "C:\\private\\jarela.sqlite", getDb }));
vi.mock("@/lib/stores/agent-configs", () => ({ listAgentConfigs }));
vi.mock("@/lib/crypto/master-key", () => ({ getMasterKeySource }));
vi.mock("@/lib/auth/access", () => ({ isLoopbackRequest }));
vi.mock("@/lib/lifecycle/build-info", () => ({
  getRunningBuildIdentity: buildInfo.getRunningBuildIdentity,
  getInstalledBuildRecord: buildInfo.getInstalledBuildRecord,
}));

import { GET } from "./route";

describe("GET /api/v1/health", () => {
  it("reports readiness diagnostics with the running and installed build identity", async () => {
    const response = GET(new Request("http://localhost/api/v1/health"));
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      status: "ok",
      agents: ["agent-a", "agent-b"],
      crypto: { source: "keychain" },
      build_id: "running-build-id",
      commit: "running-commit",
      installed_at: "2026-01-02T03:04:05.000Z",
      process_started_at: "2026-01-02T03:05:00.000Z",
      installed_build_id: "installed-build-id",
      db_path: "C:\\private\\jarela.sqlite",
    });
    expect(getDb).toHaveBeenCalledOnce();
    expect(listAgentConfigs).toHaveBeenCalledOnce();
    expect(getMasterKeySource).toHaveBeenCalledOnce();
    expect(buildInfo.getRunningBuildIdentity).toHaveBeenCalledOnce();
    expect(buildInfo.getInstalledBuildRecord).toHaveBeenCalledOnce();
  });

  it("omits the filesystem path for non-loopback callers but keeps build identity", async () => {
    const response = GET(new Request("https://jarela.example/api/v1/health"));
    const body = await response.json() as { db_path?: string; build_id?: string; installed_build_id?: string };
    expect(body.db_path).toBeUndefined();
    expect(body.build_id).toBe("running-build-id");
    expect(body.installed_build_id).toBe("installed-build-id");
  });

  it("keeps unknown build identity fields explicit as null", async () => {
    buildInfo.getRunningBuildIdentity.mockReturnValueOnce({
      buildId: null,
      commit: null,
      installedAt: null,
      processStartedAt: "2026-01-02T03:05:00.000Z",
    });
    buildInfo.getInstalledBuildRecord.mockReturnValueOnce({
      buildId: null,
      commit: null,
      installedAt: null,
    });
    const response = GET(new Request("http://localhost/api/v1/health"));
    await expect(response.json()).resolves.toEqual({
      status: "ok",
      agents: ["agent-a", "agent-b"],
      crypto: { source: "keychain" },
      build_id: null,
      commit: null,
      installed_at: null,
      process_started_at: "2026-01-02T03:05:00.000Z",
      installed_build_id: null,
      db_path: "C:\\private\\jarela.sqlite",
    });
  });
});
