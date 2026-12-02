// Cross-module seam: the health route's JSON must survive the typed client
// parser, including the build-identity fields the stale-build banner reads.
import { expect, it, vi } from "vitest";

const getDb = vi.hoisted(() => vi.fn());
const listAgentConfigs = vi.hoisted(() => vi.fn(() => [{ id: "agent-a" }]));
const getMasterKeySource = vi.hoisted(() => vi.fn(() => "keychain"));
const isLoopbackRequest = vi.hoisted(() => vi.fn(() => false));
const getRunningBuildIdentity = vi.hoisted(() => vi.fn(() => ({
  buildId: "build-running",
  commit: "abc1234",
  installedAt: "2026-12-02T06:37:51+01:00",
  processStartedAt: "2026-12-02T20:00:00.000Z",
})));
const getInstalledBuildRecord = vi.hoisted(() => vi.fn(() => ({
  buildId: "build-newer",
  commit: "def5678",
  installedAt: "2026-12-02T07:00:00Z",
})));

vi.mock("@/lib/db", () => ({ DB_PATH: "/tmp/jarela.sqlite", getDb }));
vi.mock("@/lib/stores/agent-configs", () => ({ listAgentConfigs }));
vi.mock("@/lib/crypto/master-key", () => ({ getMasterKeySource }));
vi.mock("@/lib/auth/access", () => ({ isLoopbackRequest }));
vi.mock("@/lib/lifecycle/build-info", () => ({
  getRunningBuildIdentity,
  getInstalledBuildRecord,
}));

import { GET } from "@/app/api/v1/health/route";
import { fetchHealthDetails } from "./health";

it("health payload round-trips through the typed client with build identity", async () => {
  vi.stubGlobal("fetch", vi.fn(async () => GET(new Request("http://localhost/api/v1/health"))));

  const details = await fetchHealthDetails();

  expect(details.build).toEqual({
    build_id: "build-running",
    commit: "abc1234",
    installed_at: "2026-12-02T06:37:51+01:00",
    process_started_at: "2026-12-02T20:00:00.000Z",
    installed_build_id: "build-newer",
  });
  expect(getRunningBuildIdentity).toHaveBeenCalledOnce();
  expect(getInstalledBuildRecord).toHaveBeenCalledOnce();
  vi.unstubAllGlobals();
});
