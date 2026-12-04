import { describe, it, expect, beforeEach, afterAll } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const tmpRoot = mkdtempSync(join(tmpdir(), "jarela-test-harnesses-"));
process.env.JARELA_DB_DIR = tmpRoot;

const { getDb } = await import("@/lib/db");
const { DEFAULT_HARNESS_ID } = await import("@/lib/agents/harness/types");
const {
  createCustomHarness,
  deleteCustomHarness,
  getDefaultHarnessId,
  getHarness,
  setDefaultHarnessId,
} = await import("./harnesses");

function insertAgentUsing(harnessId: string): string {
  const t = new Date().toISOString();
  const id = `agent-${harnessId}`;
  getDb()
    .prepare("INSERT INTO agent_configs (id, name, harness_id, created_at, updated_at) VALUES (?, 'Synthetic agent', ?, ?, ?)")
    .run(id, harnessId, t, t);
  return id;
}

function agentHarnessId(agentId: string): string | null {
  const row = getDb().prepare("SELECT harness_id FROM agent_configs WHERE id=?").get(agentId) as { harness_id: string | null };
  return row.harness_id;
}

afterAll(() => {
  try { rmSync(tmpRoot, { recursive: true, force: true }); } catch { /* */ }
});

beforeEach(() => {
  getDb().exec("DELETE FROM agent_configs");
});

describe("deleteCustomHarness", () => {
  it("removes the harness, detaches agents that use it, and resets the default", () => {
    const harness = createCustomHarness({ name: "Synthetic harness", sections: {} });
    setDefaultHarnessId(harness.id);
    const agentId = insertAgentUsing(harness.id);

    expect(deleteCustomHarness(harness.id)).toBe(true);

    expect(getHarness(harness.id)).toBeNull();
    expect(agentHarnessId(agentId)).toBeNull();
    expect(getDefaultHarnessId()).toBe(DEFAULT_HARNESS_ID);
  });

  it("keeps the harness, the agent link, and the default when detaching agents fails", () => {
    const harness = createCustomHarness({ name: "Synthetic harness", sections: {} });
    setDefaultHarnessId(harness.id);
    const agentId = insertAgentUsing(harness.id);
    const db = getDb();
    // Simulates a failure of the second write (I/O error, busy database).
    db.exec(
      `CREATE TRIGGER fail_detach BEFORE UPDATE ON agent_configs
       BEGIN SELECT RAISE(ABORT, 'detach failed'); END`,
    );
    try {
      expect(() => deleteCustomHarness(harness.id)).toThrow(/detach failed/);
    } finally {
      db.exec("DROP TRIGGER fail_detach");
    }

    expect(getHarness(harness.id)?.name).toBe("Synthetic harness");
    expect(agentHarnessId(agentId)).toBe(harness.id);
    expect(getDefaultHarnessId()).toBe(harness.id);
  });
});
