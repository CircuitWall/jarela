import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NextRequest } from "next/server";

const tmpRoot = mkdtempSync(join(tmpdir(), "jarela-test-scheduled-tasks-route-"));
process.env.JARELA_DB_DIR = tmpRoot;

const { GET } = await import("./route");
const {
  createScheduledTask,
  deleteScheduledTask,
  listScheduledTasks,
  markTaskAttemptFailed,
} = await import("@/lib/stores/scheduled-tasks");
const { closeDb } = await import("@/lib/db");

function listRequest(query = "") {
  return new NextRequest(`http://localhost/api/v1/scheduled-tasks${query}`);
}

beforeEach(() => {
  for (const task of listScheduledTasks()) deleteScheduledTask(task.id);
});

afterAll(() => {
  closeDb();
  try { rmSync(tmpRoot, { recursive: true, force: true }); } catch {}
});

describe("GET /api/v1/scheduled-tasks serialization (ADR-0155)", () => {
  it("serializes attempt_count as 0 for a newly created task", async () => {
    const task = createScheduledTask({
      agent_id: "agent-a",
      prompt: "check in on the report",
      kind: "once",
      schedule: "2026-12-28T09:00:00.000Z",
    });

    const res = GET(listRequest());
    expect(res.status).toBe(200);
    const body = await res.json();

    expect(body).toHaveLength(1);
    expect(body[0]).toMatchObject({
      id: task.id,
      agent_id: "agent-a",
      kind: "once",
      schedule: "2026-12-28T09:00:00.000Z",
      next_run_at: "2026-12-28T09:00:00.000Z",
      last_run_at: null,
      last_error: null,
      attempt_count: 0,
      enabled: true,
      silent: false,
    });
  });

  it("serializes retry state: attempt_count, last_error, and last_run_at", async () => {
    const schedule = "2026-12-28T09:00:00.000Z";
    const task = createScheduledTask({
      agent_id: "agent-a",
      prompt: "follow up",
      kind: "once",
      schedule,
    });
    const firstNow = new Date("2026-12-28T09:00:30.000Z");
    expect(markTaskAttemptFailed(task.id, "once", schedule, "Provider unavailable", firstNow))
      .toBe("retry_scheduled");
    const secondNow = new Date(firstNow.getTime() + 60_000);
    expect(markTaskAttemptFailed(task.id, "once", schedule, "Provider unavailable again", secondNow))
      .toBe("retry_scheduled");

    const res = GET(listRequest());
    expect(res.status).toBe(200);
    const body = await res.json();

    expect(body).toHaveLength(1);
    expect(body[0]).toMatchObject({
      id: task.id,
      attempt_count: 2,
      last_error: "Provider unavailable again",
      last_run_at: secondNow.toISOString(),
      enabled: true,
    });
  });

  it("serializes an exhausted once task as disabled with its attempt count and error kept", async () => {
    const schedule = "2026-12-28T09:00:00.000Z";
    const task = createScheduledTask({
      agent_id: "agent-a",
      prompt: "follow up",
      kind: "once",
      schedule,
    });
    const nearHorizon = new Date(Date.parse(schedule) + 24 * 60 * 60_000 - 30_000);
    expect(markTaskAttemptFailed(task.id, "once", schedule, "Provider down", nearHorizon))
      .toBe("exhausted");

    const res = GET(listRequest());
    const body = await res.json();

    expect(body).toHaveLength(1);
    expect(body[0]).toMatchObject({
      id: task.id,
      enabled: false,
      attempt_count: 1,
      last_error: "Provider down",
    });
  });

  it("filters by agent_id while keeping attempt_count on each row", async () => {
    const other = createScheduledTask({
      agent_id: "agent-a",
      prompt: "p",
      kind: "once",
      schedule: "2026-12-28T09:00:00.000Z",
    });
    const target = createScheduledTask({
      agent_id: "agent-b",
      prompt: "p",
      kind: "cron",
      schedule: "0 9 * * *",
    });
    expect(markTaskAttemptFailed(target.id, "cron", "0 9 * * *", "Timed out", new Date("2026-06-15T12:00:00.000Z")))
      .toBe("retry_scheduled");
    expect(other.id).not.toBe(target.id);

    const res = GET(listRequest("?agent_id=agent-b"));
    expect(res.status).toBe(200);
    const body = await res.json();

    expect(body).toHaveLength(1);
    expect(body[0]).toMatchObject({
      id: target.id,
      agent_id: "agent-b",
      attempt_count: 1,
      last_error: "Timed out",
    });
  });
});
