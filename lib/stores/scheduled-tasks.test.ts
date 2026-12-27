import { describe, it, expect, beforeEach, afterAll } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const tmpRoot = mkdtempSync(join(tmpdir(), "jarela-test-scheduled-tasks-"));
process.env.JARELA_DB_DIR = tmpRoot;

const {
  createScheduledTask,
  listScheduledTasks,
  getScheduledTask,
  getDueTasks,
  deleteScheduledTask,
  updateScheduledTask,
  computeNextRun,
  markTaskRan,
  markTaskAttemptFailed,
  markTaskManualRunFailed,
  markTasksDeferred,
} = await import("./scheduled-tasks");

const { registerScript } = await import("@/lib/triggers/scripts");
registerScript("reaction.test", async () => ({ preview: "test" }));

afterAll(() => {
  try { rmSync(tmpRoot, { recursive: true, force: true }); } catch {}
});

describe("scheduled-tasks store (ADR-0032)", () => {
  beforeEach(() => {
    for (const t of listScheduledTasks()) deleteScheduledTask(t.id);
  });

  it("defaults to reaction_kind='agent_prompt' with both script columns null", () => {
    const t = createScheduledTask({
      agent_id: "a",
      prompt: "hello",
      kind: "cron",
      schedule: "0 * * * *",
    });
    expect(t.reaction_kind).toBe("agent_prompt");
    expect(t.reaction_script).toBeNull();
    expect(t.reaction_script_args).toBeNull();
    expect(t.attempt_count).toBe(0);
  });

  it("accepts a stable id for an idempotently managed task", () => {
    const t = createScheduledTask({
      id: "system:weekly-pricing-refresh",
      agent_id: "a",
      prompt: "refresh pricing",
      kind: "cron",
      schedule: "0 9 * * 1",
    });

    expect(getScheduledTask("system:weekly-pricing-refresh")?.id).toBe(t.id);
  });

  it("creates a script-kind task with empty prompt sentinel", () => {
    const t = createScheduledTask({
      agent_id: "a",
      kind: "cron",
      schedule: "0 * * * *",
      reaction_kind: "script",
      reaction_script: "reaction.test",
      reaction_script_args: { title: "tick" },
    });
    expect(t.reaction_kind).toBe("script");
    expect(t.reaction_script).toBe("reaction.test");
    expect(t.reaction_script_args).toBe(JSON.stringify({ title: "tick" }));
    expect(t.prompt).toBe("");
  });

  it("requires prompt for kind='agent_prompt'", () => {
    expect(() => createScheduledTask({
      agent_id: "a",
      kind: "cron",
      schedule: "0 * * * *",
    })).toThrow(/prompt is required/);
  });

  it("rejects reaction_kind='script' without reaction_script", () => {
    expect(() => createScheduledTask({
      agent_id: "a",
      kind: "cron",
      schedule: "0 * * * *",
      reaction_kind: "script",
    })).toThrow(/requires reaction_script/);
  });

  it("rejects an unregistered reaction_script", () => {
    expect(() => createScheduledTask({
      agent_id: "a",
      kind: "cron",
      schedule: "0 * * * *",
      reaction_kind: "script",
      reaction_script: "reaction.nonexistent",
    })).toThrow(/not registered/);
  });

  it("rejects a reaction_script that lacks the reaction. prefix", () => {
    expect(() => createScheduledTask({
      agent_id: "a",
      kind: "cron",
      schedule: "0 * * * *",
      reaction_kind: "script",
      reaction_script: "documents.reindex_local_file",
    })).toThrow(/must begin with "reaction\."/);
  });

  it("updateScheduledTask: switching kind to 'script' clears the prompt-side fields and sets script columns", () => {
    const t = createScheduledTask({
      agent_id: "a",
      prompt: "old",
      kind: "cron",
      schedule: "0 * * * *",
    });
    const updated = updateScheduledTask(t.id, {
      reaction_kind: "script",
      reaction_script: "reaction.test",
      reaction_script_args: { x: 1 },
    })!;
    expect(updated.reaction_kind).toBe("script");
    expect(updated.reaction_script).toBe("reaction.test");
    expect(updated.reaction_script_args).toBe(JSON.stringify({ x: 1 }));
  });

  it("updateScheduledTask: switching kind back to 'agent_prompt' clears script columns", () => {
    const t = createScheduledTask({
      agent_id: "a",
      kind: "cron",
      schedule: "0 * * * *",
      reaction_kind: "script",
      reaction_script: "reaction.test",
      reaction_script_args: { x: 1 },
    });
    const updated = updateScheduledTask(t.id, {
      reaction_kind: "agent_prompt",
      prompt: "now an agent prompt",
    })!;
    expect(updated.reaction_kind).toBe("agent_prompt");
    expect(updated.reaction_script).toBeNull();
    expect(updated.reaction_script_args).toBeNull();
    expect(updated.prompt).toBe("now an agent prompt");
  });

  it("updateScheduledTask: kind-preserving patch can update reaction_script_args while staying in 'script' kind", () => {
    const t = createScheduledTask({
      agent_id: "a",
      kind: "cron",
      schedule: "0 * * * *",
      reaction_kind: "script",
      reaction_script: "reaction.test",
    });
    const updated = updateScheduledTask(t.id, { reaction_script_args: { y: 2 } })!;
    expect(updated.reaction_kind).toBe("script");
    expect(updated.reaction_script_args).toBe(JSON.stringify({ y: 2 }));
    // Cannot clear reaction_script while still in 'script' mode.
    expect(() => updateScheduledTask(t.id, { reaction_script: null })).toThrow(/cannot be cleared/);
  });

  it("getScheduledTask returns the persisted reaction columns", () => {
    const t = createScheduledTask({
      agent_id: "a",
      kind: "cron",
      schedule: "0 * * * *",
      reaction_kind: "script",
      reaction_script: "reaction.test",
      reaction_script_args: { hello: "world" },
    });
    const fetched = getScheduledTask(t.id)!;
    expect(fetched.reaction_kind).toBe("script");
    expect(fetched.reaction_script).toBe("reaction.test");
    expect(fetched.reaction_script_args).toBe(JSON.stringify({ hello: "world" }));
  });

  describe("markTasksDeferred", () => {
    it("stamps last_error on the given rows without advancing next_run_at", () => {
      const t = createScheduledTask({
        agent_id: "a",
        prompt: "x",
        kind: "cron",
        schedule: "0 * * * *",
      });
      const before = getScheduledTask(t.id)!;
      const changes = markTasksDeferred([t.id], "Deferred: locked");
      expect(changes).toBe(1);
      const after = getScheduledTask(t.id)!;
      expect(after.last_error).toBe("Deferred: locked");
      expect(after.next_run_at).toBe(before.next_run_at);
      expect(after.last_run_at).toBeNull();
    });

    it("is idempotent: re-stamping the same reason makes no changes", () => {
      const t = createScheduledTask({
        agent_id: "a",
        prompt: "x",
        kind: "cron",
        schedule: "0 * * * *",
      });
      expect(markTasksDeferred([t.id], "Deferred: locked")).toBe(1);
      expect(markTasksDeferred([t.id], "Deferred: locked")).toBe(0);
    });

    it("returns 0 for an empty id list", () => {
      expect(markTasksDeferred([], "Deferred: locked")).toBe(0);
    });
  });

  it("markTaskRan keeps a failure across non-success runs and clears it on success", () => {
    const t = createScheduledTask({
      agent_id: "a",
      prompt: "p",
      kind: "cron",
      schedule: "0 * * * *",
    });

    markTaskRan(t.id, "cron", "0 * * * *", "Synthetic failure");
    expect(getScheduledTask(t.id)?.last_error).toBe("Synthetic failure");

    markTaskRan(t.id, "cron", "0 * * * *", undefined, { success: false });
    expect(getScheduledTask(t.id)?.last_error).toBe("Synthetic failure");

    markTaskRan(t.id, "cron", "0 * * * *", undefined, { success: true });
    expect(getScheduledTask(t.id)?.last_error).toBeNull();
  });

  it("updateScheduledTask: re-associates a task to a different agent without rescheduling", () => {
    const t = createScheduledTask({
      agent_id: "a",
      prompt: "p",
      kind: "cron",
      schedule: "0 * * * *",
    });
    const originalNext = t.next_run_at;
    const updated = updateScheduledTask(t.id, { agent_id: "b" })!;
    expect(updated.agent_id).toBe("b");
    expect(updated.next_run_at).toBe(originalNext);
    expect(updated.prompt).toBe("p");
  });

  it("updateScheduledTask resets attempt_count and last_error", () => {
    const schedule = "0 * * * *";
    const t = createScheduledTask({ agent_id: "a", prompt: "p", kind: "cron", schedule });
    const slot = computeNextRun("cron", schedule, new Date("2026-12-27T10:15:00.000Z"));
    markTaskAttemptFailed(t.id, "cron", schedule, "Provider unavailable", new Date(slot.getTime() - 30 * 60_000));
    expect(getScheduledTask(t.id)?.attempt_count).toBe(1);
    const updated = updateScheduledTask(t.id, { description: "renamed" })!;
    expect(updated.attempt_count).toBe(0);
    expect(updated.last_error).toBeNull();
  });

  it("markTaskRan resets attempt_count on a terminal cron run", () => {
    const schedule = "0 * * * *";
    const t = createScheduledTask({ agent_id: "a", prompt: "p", kind: "cron", schedule });
    const slot = computeNextRun("cron", schedule, new Date("2026-12-27T10:15:00.000Z"));
    markTaskAttemptFailed(t.id, "cron", schedule, "Provider unavailable", new Date(slot.getTime() - 30 * 60_000));
    expect(getScheduledTask(t.id)?.attempt_count).toBe(1);
    markTaskRan(t.id, "cron", schedule, "Cancelled by user", { success: false });
    const after = getScheduledTask(t.id)!;
    expect(after.attempt_count).toBe(0);
    expect(after.last_error).toBe("Cancelled by user");
  });

  describe("markTaskAttemptFailed (ADR-0155)", () => {
    it("returns exhausted without throwing when the row is missing", () => {
      expect(markTaskAttemptFailed("missing-task", "once", "2026-12-27T10:00:00.000Z", "boom"))
        .toBe("exhausted");
    });

    it("once: schedules 1m then 2m retries, keeps the row, and records failure state", () => {
      const scheduled = "2026-12-27T10:00:00.000Z";
      const t = createScheduledTask({ agent_id: "a", prompt: "p", kind: "once", schedule: scheduled });
      const firstNow = new Date("2026-12-27T10:00:30.000Z");

      expect(markTaskAttemptFailed(t.id, "once", scheduled, "LLM unavailable", firstNow)).toBe("retry_scheduled");
      const afterFirst = getScheduledTask(t.id)!;
      expect(afterFirst.enabled).toBe(1);
      expect(afterFirst.attempt_count).toBe(1);
      expect(afterFirst.last_error).toBe("LLM unavailable");
      expect(afterFirst.last_run_at).toBe(firstNow.toISOString());
      expect(afterFirst.next_run_at).toBe(new Date(firstNow.getTime() + 60_000).toISOString());

      const secondNow = new Date(afterFirst.next_run_at);
      expect(markTaskAttemptFailed(t.id, "once", scheduled, "LLM unavailable", secondNow)).toBe("retry_scheduled");
      const afterSecond = getScheduledTask(t.id)!;
      expect(afterSecond.enabled).toBe(1);
      expect(afterSecond.attempt_count).toBe(2);
      expect(afterSecond.next_run_at).toBe(new Date(secondNow.getTime() + 2 * 60_000).toISOString());
    });

    it("once: keeps the row due on backoff and not before", () => {
      const scheduled = "2026-12-27T10:00:00.000Z";
      const t = createScheduledTask({ agent_id: "a", prompt: "p", kind: "once", schedule: scheduled });
      const at = new Date("2026-12-27T10:00:30.000Z");
      markTaskAttemptFailed(t.id, "once", scheduled, "LLM unavailable", at);
      expect(getDueTasks(new Date(at.getTime() + 30_000)).map((row) => row.id)).not.toContain(t.id);
      const due = getDueTasks(new Date(at.getTime() + 60_000));
      expect(due.map((row) => row.id)).toContain(t.id);
      expect(due.find((row) => row.id === t.id)?.attempt_count).toBe(1);
    });

    it("once: exhausts and disables the row when the next retry passes 24h after the scheduled time", () => {
      const scheduled = "2026-12-27T10:00:00.000Z";
      const t = createScheduledTask({ agent_id: "a", prompt: "p", kind: "once", schedule: scheduled });
      const nearHorizon = new Date(Date.parse(scheduled) + 24 * 60 * 60_000 - 30_000);

      expect(markTaskAttemptFailed(t.id, "once", scheduled, "Provider down", nearHorizon)).toBe("exhausted");
      const row = getScheduledTask(t.id);
      expect(row).not.toBeNull();
      expect(row!.enabled).toBe(0);
      expect(row!.attempt_count).toBe(1);
      expect(row!.last_error).toBe("Provider down");
      expect(row!.last_run_at).toBe(nearHorizon.toISOString());
      expect(row!.next_run_at).toBe(t.next_run_at);
      expect(getDueTasks(new Date(nearHorizon.getTime() + 48 * 60 * 60_000))).toEqual([]);
    });

    it("bounds the stored last_error length", () => {
      const scheduled = "2026-12-27T10:00:00.000Z";
      const t = createScheduledTask({ agent_id: "a", prompt: "p", kind: "once", schedule: scheduled });
      markTaskAttemptFailed(t.id, "once", scheduled, "x".repeat(1200), new Date("2026-12-27T10:00:30.000Z"));
      const row = getScheduledTask(t.id)!;
      expect(row.last_error).not.toBeNull();
      expect(row.last_error!.length).toBeLessThanOrEqual(500);
    });

    it("cron: schedules a backoff retry without advancing the regular slot", () => {
      const schedule = "0 * * * *";
      const t = createScheduledTask({ agent_id: "a", prompt: "p", kind: "cron", schedule });
      const slot = computeNextRun("cron", schedule, new Date("2026-12-27T10:15:00.000Z"));
      const at = new Date(slot.getTime() - 30 * 60_000);

      expect(markTaskAttemptFailed(t.id, "cron", schedule, "Queue full", at)).toBe("retry_scheduled");
      const afterFirst = getScheduledTask(t.id)!;
      expect(afterFirst.enabled).toBe(1);
      expect(afterFirst.attempt_count).toBe(1);
      expect(afterFirst.last_error).toBe("Queue full");
      expect(afterFirst.last_run_at).toBe(at.toISOString());
      expect(afterFirst.next_run_at).toBe(new Date(at.getTime() + 60_000).toISOString());
      expect(afterFirst.next_run_at).not.toBe(slot.toISOString());

      const secondAt = new Date(afterFirst.next_run_at);
      expect(markTaskAttemptFailed(t.id, "cron", schedule, "Queue full", secondAt)).toBe("retry_scheduled");
      const afterSecond = getScheduledTask(t.id)!;
      expect(afterSecond.attempt_count).toBe(2);
      expect(afterSecond.next_run_at).toBe(new Date(secondAt.getTime() + 2 * 60_000).toISOString());
    });

    it("cron: exhausts at the next regular slot, advances to it, and resets attempts", () => {
      const schedule = "0 * * * *";
      const t = createScheduledTask({ agent_id: "a", prompt: "p", kind: "cron", schedule });
      const slot = computeNextRun("cron", schedule, new Date("2026-12-27T10:15:00.000Z"));
      const at = new Date(slot.getTime() - 30_000);

      expect(markTaskAttemptFailed(t.id, "cron", schedule, "LLM unavailable", at)).toBe("exhausted");
      const row = getScheduledTask(t.id)!;
      expect(row.enabled).toBe(1);
      expect(row.next_run_at).toBe(slot.toISOString());
      expect(row.attempt_count).toBe(0);
      expect(row.last_error).toBe("LLM unavailable");
      expect(row.last_run_at).toBe(at.toISOString());
    });

    it("cron: a later successful markTaskRan clears last_error and resets attempt_count", () => {
      const schedule = "0 * * * *";
      const t = createScheduledTask({ agent_id: "a", prompt: "p", kind: "cron", schedule });
      const slot = computeNextRun("cron", schedule, new Date("2026-12-27T10:15:00.000Z"));
      const at = new Date(slot.getTime() - 30 * 60_000);
      markTaskAttemptFailed(t.id, "cron", schedule, "Provider unavailable", at);
      const retrying = getScheduledTask(t.id)!;
      expect(retrying.attempt_count).toBe(1);
      expect(retrying.last_error).toBe("Provider unavailable");

      markTaskRan(t.id, "cron", schedule, undefined, { success: true });
      const after = getScheduledTask(t.id)!;
      expect(after.attempt_count).toBe(0);
      expect(after.last_error).toBeNull();
      expect(after.next_run_at).not.toBe(retrying.next_run_at);
      expect(after.next_run_at).toBe(computeNextRun("cron", schedule, new Date(after.last_run_at!)).toISOString());
    });

    it("cron: disables the row when the cron schedule cannot be parsed", () => {
      const schedule = "0 * * * *";
      const t = createScheduledTask({ agent_id: "a", prompt: "p", kind: "cron", schedule });
      expect(markTaskAttemptFailed(t.id, "cron", "not a cron", "boom", new Date("2026-12-27T10:15:00.000Z")))
        .toBe("exhausted");
      const row = getScheduledTask(t.id)!;
      expect(row.enabled).toBe(0);
      expect(row.last_error).toMatch(/^Cron parse failed:/);
    });
  });

  describe("markTaskManualRunFailed (ADR-0155)", () => {
    it("records the error without touching schedule, enabled state, or attempt_count", () => {
      const future = new Date(Date.now() + 24 * 60 * 60_000).toISOString();
      const t = createScheduledTask({ agent_id: "a", prompt: "future once", kind: "once", schedule: future });
      const at = new Date("2026-12-27T10:00:00.000Z");
      expect(markTaskManualRunFailed(t.id, "LLM unavailable", at)).toBe(true);
      const row = getScheduledTask(t.id)!;
      expect(row).not.toBeNull();
      expect(row.enabled).toBe(1);
      expect(row.attempt_count).toBe(0);
      expect(row.next_run_at).toBe(t.next_run_at);
      expect(row.last_run_at).toBe(at.toISOString());
      expect(row.last_error).toBe("LLM unavailable");
      expect(markTaskManualRunFailed("missing-task", "boom")).toBe(false);
    });
  });
});
