import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const tmpRoot = mkdtempSync(join(tmpdir(), "jarela-test-integrations-tool-"));
process.env.JARELA_DB_DIR = tmpRoot;

afterAll(() => {
  try { rmSync(tmpRoot, { recursive: true, force: true }); } catch { /* */ }
});

// Real DB + real stores: this is the contract integration check for
// list_integrations reporting credential health.
const { getDb } = await import("@/lib/db");
const { saveIntegration } = await import("@/lib/stores/integrations");
const {
  __resetCredentialHealthForTests,
  recordCredentialFailure,
  recordCredentialSuccess,
} = await import("@/lib/stores/integration-health");
const { getIntegrationSetupTool, listIntegrationsTool } = await import("./integrations");

interface IntegrationRow {
  id: string;
  status: string;
  credential_status?: string;
  credential_checked_at?: string | null;
  credential_error?: string | null;
}

function wipeAll(): void {
  const db = getDb();
  db.exec("DELETE FROM credentials WHERE type='integration'");
  db.exec("DELETE FROM memory_store WHERE namespace='integration_health'");
  db.exec("DELETE FROM memory_store WHERE namespace='integrations'");
  __resetCredentialHealthForTests();
}

beforeEach(wipeAll);

async function githubRow(): Promise<IntegrationRow> {
  const payload = JSON.parse(String(await listIntegrationsTool.invoke({}))) as {
    integrations: IntegrationRow[];
  };
  const row = payload.integrations.find((entry) => entry.id === "github");
  if (!row) throw new Error("github row missing from list_integrations");
  return row;
}

describe("list_integrations credential health", () => {
  it("reports a configured credential as configured + unverified with no observation", async () => {
    saveIntegration("github", { token: "test" });

    const row = await githubRow();
    expect(row.status).toBe("configured");
    expect(row.credential_status).toBe("unverified");
    expect(row.credential_checked_at).toBeNull();
    expect(row).not.toHaveProperty("credential_error");
  });

  it("reports invalid (not configured) when the stored credential was rejected", async () => {
    saveIntegration("github", { token: "test" });
    recordCredentialFailure("github", {
      source: "tool",
      statusCode: 401,
      message: "Bad credentials",
    });

    const row = await githubRow();
    expect(row.status).toBe("invalid");
    expect(row.credential_status).toBe("invalid");
    expect(typeof row.credential_checked_at).toBe("string");
    expect(row.credential_error).toBe("Bad credentials");
  });

  it("returns to configured once the credential is verified again", async () => {
    saveIntegration("github", { token: "test" });
    recordCredentialFailure("github", { source: "tool", statusCode: 401, message: "Bad credentials" });
    recordCredentialSuccess("github", "tool");

    const row = await githubRow();
    expect(row.status).toBe("configured");
    expect(row.credential_status).toBe("verified");
    expect(row).not.toHaveProperty("credential_error");
  });

  it("leaves an unconfigured integration as not_configured without credential fields", async () => {
    const row = await githubRow();
    expect(row.status).toBe("not_configured");
    expect(row).not.toHaveProperty("credential_status");
    expect(row).not.toHaveProperty("credential_checked_at");
  });
});

describe("get_integration_setup credential health", () => {
  it("carries the same invalid status and error", async () => {
    saveIntegration("github", { token: "test" });
    recordCredentialFailure("github", {
      source: "tool",
      statusCode: 401,
      message: "Bad credentials",
    });

    const setup = JSON.parse(String(await getIntegrationSetupTool.invoke({ id: "github" }))) as IntegrationRow;
    expect(setup.status).toBe("invalid");
    expect(setup.credential_status).toBe("invalid");
    expect(setup.credential_error).toBe("Bad credentials");
  });
});
