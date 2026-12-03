import { describe, it, expect, afterAll, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const tmpRoot = mkdtempSync(join(tmpdir(), "jarela-test-delegate-sessions-"));
process.env.JARELA_DB_DIR = tmpRoot;

const sessions = await import("./delegate-sessions");
const { getDb } = await import("@/lib/db");

afterAll(() => {
  try { rmSync(tmpRoot, { recursive: true, force: true }); } catch {}
});

const DAY_MS = 24 * 60 * 60 * 1000;
const staleTimestamp = () => new Date(Date.now() - 31 * DAY_MS).toISOString();

describe.each([
  { provider: "claude", table: "claude_delegate_sessions", get: sessions.getClaudeSession, remember: sessions.rememberClaudeSession },
  { provider: "codex", table: "codex_delegate_sessions", get: sessions.getCodexSession, remember: sessions.rememberCodexSession },
])("$provider delegate session store", ({ table, get, remember }) => {
  it("returns null for a project that has never delegated", () => {
    expect(get("/tmp/never-seen")).toBeNull();
  });

  it("round-trips a session id for a project key", () => {
    remember("/tmp/proj-a", "session-123");
    expect(get("/tmp/proj-a")).toBe("session-123");
  });

  it("upserts — a second remember for the same key overwrites the session id", () => {
    remember("/tmp/proj-b", "session-old");
    remember("/tmp/proj-b", "session-new");
    expect(get("/tmp/proj-b")).toBe("session-new");
  });

  it("keeps separate projects independent", () => {
    remember("/tmp/proj-c", "session-c");
    remember("/tmp/proj-c:feature-x", "session-c-feature-x");
    expect(get("/tmp/proj-c")).toBe("session-c");
    expect(get("/tmp/proj-c:feature-x")).toBe("session-c-feature-x");
  });

  it("treats a session older than the TTL as expired", () => {
    remember("/tmp/proj-stale", "session-stale");
    getDb().prepare(`UPDATE ${table} SET updated_at=? WHERE project_key=?`).run(staleTimestamp(), "/tmp/proj-stale");
    expect(get("/tmp/proj-stale")).toBeNull();
  });

  it("prunes expired rows as a side effect of a subsequent remember", () => {
    remember("/tmp/proj-old", "session-old");
    getDb().prepare(`UPDATE ${table} SET updated_at=? WHERE project_key=?`).run(staleTimestamp(), "/tmp/proj-old");

    remember("/tmp/proj-trigger-prune", "session-trigger");

    const row = getDb().prepare(`SELECT project_key FROM ${table} WHERE project_key=?`).get("/tmp/proj-old");
    expect(row).toBeUndefined();
  });
});

describe("copilot delegate session store (memory_store backed)", () => {
  it("returns null for a project that has never delegated", () => {
    expect(sessions.getCopilotSession("/tmp/copilot-never-seen")).toBeNull();
  });

  it("round-trips a session id and keeps projects independent", () => {
    sessions.rememberCopilotSession("/tmp/copilot-a", "session-a");
    sessions.rememberCopilotSession("/tmp/copilot-b", "session-b");
    expect(sessions.getCopilotSession("/tmp/copilot-a")).toBe("session-a");
    expect(sessions.getCopilotSession("/tmp/copilot-b")).toBe("session-b");
  });

  it("treats a session older than the TTL as expired", () => {
    sessions.rememberCopilotSession("/tmp/copilot-stale", "session-stale");
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(Date.now() + 31 * DAY_MS);
      expect(sessions.getCopilotSession("/tmp/copilot-stale")).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });
});
