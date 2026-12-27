import { describe, it, expect, beforeEach, afterAll } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const tmpRoot = mkdtempSync(join(tmpdir(), "jarela-test-scheduled-task-handler-"));
process.env.JARELA_DB_DIR = tmpRoot;

const {
  createScheduledTask,
  listScheduledTasks,
  deleteScheduledTask,
  getScheduledTask,
} = await import("@/lib/stores/scheduled-tasks");
const { scheduledTaskHandler, firingForTaskId } = await import("./scheduled-task");
const { registerScript } = await import("@/lib/triggers/scripts");
const { subscribe } = await import("@/lib/notifications/bus");
const { getDb } = await import("@/lib/db");
const { WEEKLY_PRICING_TASK_ID, WEEKLY_PRICING_TASK_PROMPT, LEGACY_WEEKLY_PRICING_TASK_PROMPT } = await import("@/lib/pricing/maintenance-task");

registerScript("reaction.test", async () => ({ preview: "test" }));

afterAll(() => {
  try { rmSync(tmpRoot, { recursive: true, force: true }); } catch {}
});

describe("scheduledTaskHandler (ADR-0032)", () => {
  beforeEach(() => {
    for (const t of listScheduledTasks()) deleteScheduledTask(t.id);
  });

  it("persistently upgrades the unmodified built-in pricing prompt before firing", () => {
    createScheduledTask({
      id: WEEKLY_PRICING_TASK_ID, agent_id: "a", prompt: LEGACY_WEEKLY_PRICING_TASK_PROMPT,
      kind: "cron", schedule: "0 9 * * 1", silent: true,
    });
    const firing = firingForTaskId(WEEKLY_PRICING_TASK_ID);
    expect(firing?.mode).toBe("prompt");
    if (firing?.mode !== "prompt") throw new Error("expected prompt firing");
    expect(firing.prompt).toBe(WEEKLY_PRICING_TASK_PROMPT);
    expect(getScheduledTask(WEEKLY_PRICING_TASK_ID)).toMatchObject({ prompt: WEEKLY_PRICING_TASK_PROMPT, silent: 1, schedule: "0 9 * * 1" });
  });

  it("preserves user-customized pricing prompts", () => {
    createScheduledTask({ id: WEEKLY_PRICING_TASK_ID, agent_id: "a", prompt: "My custom pricing procedure", kind: "cron", schedule: "0 9 * * 1" });
    expect(firingForTaskId(WEEKLY_PRICING_TASK_ID)).toMatchObject({ prompt: "My custom pricing procedure" });
    expect(getScheduledTask(WEEKLY_PRICING_TASK_ID)?.prompt).toBe("My custom pricing procedure");
  });
  it("emits a PromptFiring for kind='agent_prompt' tasks (default)", async () => {
    const t = createScheduledTask({
      agent_id: "a",
      prompt: "do the thing",
      kind: "once",
      schedule: new Date(Date.now() - 1000).toISOString(),
    });
    const firings = await scheduledTaskHandler.getDueFirings(new Date());
    expect(firings).toHaveLength(1);
    const fired = firings[0];
    if (fired.mode !== "prompt") throw new Error("expected prompt firing");
    expect(fired.agentId).toBe("a");
    expect(fired.prompt).toBe("do the thing");
    expect(fired.id).toBe(t.id);
  });

  it("emits a ScriptFiring with task descriptor in args for kind='script'", async () => {
    const t = createScheduledTask({
      agent_id: "a",
      kind: "once",
      schedule: new Date(Date.now() - 1000).toISOString(),
      reaction_kind: "script",
      reaction_script: "reaction.test",
      reaction_script_args: { title: "tick", level: "info" },
      description: "hourly tick",
    });
    const firings = await scheduledTaskHandler.getDueFirings(new Date());
    expect(firings).toHaveLength(1);
    const fired = firings[0];
    if (fired.mode !== "script") throw new Error("expected script firing");
    expect(fired.script).toBe("reaction.test");
    const args = fired.args ?? {};
    expect(args).toMatchObject({ title: "tick", level: "info" });
    // Diff context must NOT be injected for scheduled tasks.
    expect(args.previous).toBeUndefined();
    expect(args.current).toBeUndefined();
    const descriptor = args.task as Record<string, unknown>;
    expect(descriptor.id).toBe(t.id);
    expect(descriptor.agent_id).toBe("a");
    expect(descriptor.description).toBe("hourly tick");
    expect(descriptor.schedule_kind).toBe("once");
    expect(fired.meta?.reaction_kind).toBe("script");
    expect(fired.meta?.reaction_script).toBe("reaction.test");
  });

  it("markFired advances the schedule for cron tasks regardless of mode", () => {
    const t = createScheduledTask({
      agent_id: "a",
      kind: "cron",
      schedule: "0 * * * *",
      reaction_kind: "script",
      reaction_script: "reaction.test",
    });
    const before = getScheduledTask(t.id)!;
    const firing = firingForTaskId(t.id)!;
    scheduledTaskHandler.markFired(firing, {
      status: "done",
      preview: "ok",
      threadId: "",
    });
    const after = getScheduledTask(t.id)!;
    // Cron tasks survive markFired and have an advanced next_run_at.
    expect(after).not.toBeNull();
    expect(Date.parse(after.next_run_at)).toBeGreaterThanOrEqual(Date.parse(before.next_run_at));
    expect(after.last_run_at).not.toBeNull();
  });

  it("markFired clears last_error on terminal success and preserves it on user cancellation", () => {
    const t = createScheduledTask({
      agent_id: "a",
      kind: "cron",
      schedule: "0 3 1 1 *",
      reaction_kind: "script",
      reaction_script: "reaction.test",
    });
    const firing = firingForTaskId(t.id)!;

    scheduledTaskHandler.markFired(firing, { status: "error", preview: "", threadId: "", error: "Synthetic failure" });
    expect(getScheduledTask(t.id)?.last_error).toBe("Synthetic failure");
    expect(getScheduledTask(t.id)?.attempt_count).toBe(1);

    scheduledTaskHandler.markFired(firing, { status: "cancelled", preview: "", threadId: "", cancelActor: "user" });
    expect(getScheduledTask(t.id)?.last_error).toBe("Synthetic failure");
    expect(getScheduledTask(t.id)?.attempt_count).toBe(0);

    scheduledTaskHandler.markFired(firing, { status: "done", preview: "", threadId: "" });
    expect(getScheduledTask(t.id)?.last_error).toBeNull();

    scheduledTaskHandler.markFired(firing, { status: "skipped", preview: "", threadId: "" });
    expect(getScheduledTask(t.id)?.last_error).toBeNull();
  });

  it("markFired retries a failed one-shot task instead of deleting it", () => {
    const scheduledAt = new Date(Date.now() - 60_000).toISOString();
    const t = createScheduledTask({
      agent_id: "a",
      prompt: "do the thing",
      kind: "once",
      schedule: scheduledAt,
    });
    const firing = firingForTaskId(t.id)!;
    const before = Date.now();
    scheduledTaskHandler.markFired(firing, { status: "error", preview: "", threadId: "", error: "LLM unavailable" });

    const after = getScheduledTask(t.id)!;
    expect(after).not.toBeNull();
    expect(after.attempt_count).toBe(1);
    expect(after.last_error).toBe("LLM unavailable");
    expect(after.last_run_at).not.toBeNull();
    expect(Date.parse(after.next_run_at)).toBeGreaterThanOrEqual(before + 60_000 - 100);
    expect(Date.parse(after.next_run_at)).toBeLessThan(before + 120_000);
  });

  it("markFired retries a cron failure without advancing to the regular slot, then resets on success", () => {
    const t = createScheduledTask({
      agent_id: "a",
      kind: "cron",
      schedule: "0 3 1 1 *",
      reaction_kind: "script",
      reaction_script: "reaction.test",
    });
    const firing = firingForTaskId(t.id)!;
    const regularNext = Date.parse(getScheduledTask(t.id)!.next_run_at);
    const before = Date.now();
    scheduledTaskHandler.markFired(firing, { status: "error", preview: "", threadId: "", error: "LLM unavailable" });

    const retrying = getScheduledTask(t.id)!;
    expect(retrying.attempt_count).toBe(1);
    expect(retrying.last_error).toBe("LLM unavailable");
    expect(Date.parse(retrying.next_run_at)).toBeLessThan(regularNext);
    expect(Date.parse(retrying.next_run_at)).toBeLessThan(before + 120_000);

    const retryFiring = firingForTaskId(t.id)!;
    scheduledTaskHandler.markFired(retryFiring, { status: "done", preview: "ok", threadId: "" });
    const done = getScheduledTask(t.id)!;
    expect(done.attempt_count).toBe(0);
    expect(done.last_error).toBeNull();
    expect(Date.parse(done.next_run_at)).toBeGreaterThanOrEqual(regularNext - 1000);
  });

  it("markFired retries system cancellations and expires queue-expired runs", () => {
    for (const outcome of [
      { status: "cancelled" as const, preview: "", threadId: "", cancelActor: "system" as const, cancelDetail: "the app shut down" },
      { status: "expired" as const, preview: "", threadId: "" },
    ]) {
      const t = createScheduledTask({
        agent_id: "a",
        prompt: "ping",
        kind: "once",
        schedule: new Date(Date.now() - 60_000).toISOString(),
      });
      scheduledTaskHandler.markFired(firingForTaskId(t.id)!, outcome);
      const row = getScheduledTask(t.id)!;
      expect(row, outcome.status).not.toBeNull();
      expect(row.attempt_count).toBe(1);
      expect(row.last_error).toBeTruthy();
    }
  });

  it("markFired disables a once task once the 24h retry window is exhausted", () => {
    const t = createScheduledTask({
      agent_id: "a",
      prompt: "late",
      kind: "once",
      schedule: new Date(Date.now() - 25 * 60 * 60_000).toISOString(),
    });
    scheduledTaskHandler.markFired(firingForTaskId(t.id)!, {
      status: "error", preview: "", threadId: "", error: "LLM unavailable",
    });
    const row = getScheduledTask(t.id)!;
    expect(row.enabled).toBe(0);
    expect(row.last_error).toBe("LLM unavailable");
    expect(row.attempt_count).toBe(1);
  });

  it("markFired publishes when retries are exhausted", () => {
    const t = createScheduledTask({
      agent_id: "a",
      prompt: "late",
      kind: "once",
      schedule: new Date(Date.now() - 23.5 * 60 * 60_000).toISOString(),
    });
    getDb().prepare("UPDATE scheduled_tasks SET attempt_count=6 WHERE id=?").run(t.id);
    const events: unknown[] = [];
    const unsub = subscribe((evt) => { events.push(evt); });
    try {
      scheduledTaskHandler.markFired(firingForTaskId(t.id)!, {
        status: "error", preview: "", threadId: "", error: "LLM unavailable",
      });
    } finally { unsub(); }
    expect(getScheduledTask(t.id)?.enabled).toBe(0);
    expect(events.filter((evt) => (evt as { type?: string }).type === "task_completed")).toHaveLength(1);
  });

  it("keeps a manual run-now failure off the retry schedule", () => {
    const future = new Date(Date.now() + 24 * 60 * 60_000).toISOString();
    for (const task of [
      createScheduledTask({ agent_id: "a", prompt: "future once", kind: "once", schedule: future }),
      createScheduledTask({ agent_id: "a", kind: "cron", schedule: "0 3 1 1 *", reaction_kind: "script", reaction_script: "reaction.test" }),
    ]) {
      const firing = firingForTaskId(task.id)!;
      const manual = { ...firing, meta: { ...(firing.meta ?? {}), queueLane: "interactive" } };
      scheduledTaskHandler.markFired(manual, { status: "error", preview: "", threadId: "", error: "LLM unavailable" });
      const after = getScheduledTask(task.id)!;
      expect(after).not.toBeNull();
      expect(after.enabled).toBe(1);
      expect(after.attempt_count).toBe(0);
      expect(after.last_error).toBe("LLM unavailable");
      expect(after.next_run_at).toBe(task.next_run_at);
    }
  });

  it("markFired publishes only the first failure and exhaustion for intermediate retries", () => {
    const t = createScheduledTask({
      agent_id: "a",
      prompt: "ping",
      kind: "once",
      schedule: new Date(Date.now() - 60_000).toISOString(),
    });
    const events: unknown[] = [];
    const unsub = subscribe((evt) => { events.push(evt); });
    try {
      scheduledTaskHandler.markFired(firingForTaskId(t.id)!, { status: "error", preview: "", threadId: "", error: "down" });
      scheduledTaskHandler.markFired(firingForTaskId(t.id)!, { status: "error", preview: "", threadId: "", error: "still down" });
      scheduledTaskHandler.markFired(firingForTaskId(t.id)!, { status: "error", preview: "", threadId: "", error: "exhausted attempt" });
    } finally { unsub(); }
    expect(getScheduledTask(t.id)?.attempt_count).toBe(3);
    expect(events.filter((evt) => (evt as { type?: string }).type === "task_completed")).toHaveLength(1);
  });

  it("emits overdue once and cron firings with a future cron expiry after downtime", async () => {
    const once = createScheduledTask({
      agent_id: "a",
      prompt: "overdue once",
      kind: "once",
      schedule: new Date(Date.now() - 5 * 60 * 60_000).toISOString(),
    });
    const pastNext = new Date(Date.now() - 3 * 60 * 60_000).toISOString();
    const cron = createScheduledTask({
      agent_id: "a",
      prompt: "overdue cron",
      kind: "cron",
      schedule: "*/5 * * * *",
    });
    getDb().prepare("UPDATE scheduled_tasks SET next_run_at=? WHERE id=?").run(pastNext, cron.id);

    const due = await scheduledTaskHandler.getDueFirings(new Date());
    const dueIds = due.map((firing) => firing.id);
    expect(dueIds).toContain(once.id);
    expect(dueIds).toContain(cron.id);

    const onceFiring = firingForTaskId(once.id)!;
    expect(onceFiring.meta?.expiresAt).toBeUndefined();
    const cronFiring = firingForTaskId(cron.id)!;
    expect(typeof cronFiring.meta?.expiresAt).toBe("number");
    expect(cronFiring.meta?.expiresAt as number).toBeGreaterThan(Date.now());
  });

  it("markFired deletes one-shot tasks after firing (script mode)", () => {
    const t = createScheduledTask({
      agent_id: "a",
      kind: "once",
      schedule: new Date(Date.now() + 60_000).toISOString(),
      reaction_kind: "script",
      reaction_script: "reaction.test",
    });
    const firing = firingForTaskId(t.id)!;
    scheduledTaskHandler.markFired(firing, {
      status: "done",
      preview: "ok",
      threadId: "",
    });
    expect(getScheduledTask(t.id)).toBeNull();
  });

  it("markFired publishes a task_completed notification for script firings", async () => {
    const t = createScheduledTask({
      agent_id: "agent-9",
      kind: "cron",
      schedule: "0 * * * *",
      reaction_kind: "script",
      reaction_script: "reaction.test",
    });
    const firing = firingForTaskId(t.id)!;
    const events: unknown[] = [];
    const unsub = subscribe((evt) => { events.push(evt); });
    try {
      scheduledTaskHandler.markFired(firing, {
        status: "done",
        preview: "ok",
        threadId: "",
      });
    } finally {
      unsub();
    }
    expect(events.length).toBeGreaterThan(0);
    const last = events[events.length - 1] as Record<string, unknown>;
    expect(last.type).toBe("task_completed");
    expect(last.task_id).toBe(t.id);
    expect(last.agent_id).toBe("agent-9");
    expect(String(last.prompt)).toContain("reaction.test");
  });

  it("firingForTaskId returns null for unknown id", () => {
    expect(firingForTaskId("nope")).toBeNull();
  });

  it("markFired publishes a silent refresh event for silent prompt firings", async () => {
    const t = createScheduledTask({
      agent_id: "a",
      prompt: "ping",
      kind: "cron",
      schedule: "0 * * * *",
      silent: true,
    });
    const firing = firingForTaskId(t.id)!;
    if (firing.mode !== "prompt") throw new Error("expected prompt firing");
    expect(firing.silent).toBe(true);
    const events: unknown[] = [];
    const unsub = subscribe((evt) => { events.push(evt); });
    try {
      scheduledTaskHandler.markFired(firing, { status: "done", preview: "ok", threadId: "th" });
    } finally { unsub(); }
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ type: "task_completed", silent: true });
  });

  it("markFired publishes a silent refresh event for silent script firings", async () => {
    const t = createScheduledTask({
      agent_id: "a",
      kind: "cron",
      schedule: "0 * * * *",
      reaction_kind: "script",
      reaction_script: "reaction.test",
      silent: true,
    });
    const firing = firingForTaskId(t.id)!;
    if (firing.mode !== "script") throw new Error("expected script firing");
    expect(firing.meta?.silent).toBe(true);
    const events: unknown[] = [];
    const unsub = subscribe((evt) => { events.push(evt); });
    try {
      scheduledTaskHandler.markFired(firing, { status: "done", preview: "ok", threadId: "" });
    } finally { unsub(); }
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ type: "task_completed", silent: true });
  });

  it("markFired still publishes for silent firings when an error occurred", async () => {
    const t = createScheduledTask({
      agent_id: "a",
      kind: "cron",
      schedule: "0 * * * *",
      reaction_kind: "script",
      reaction_script: "reaction.test",
      silent: true,
    });
    const firing = firingForTaskId(t.id)!;
    const events: unknown[] = [];
    const unsub = subscribe((evt) => { events.push(evt); });
    try {
      scheduledTaskHandler.markFired(firing, { status: "error", preview: "", threadId: "", error: "boom" });
    } finally { unsub(); }
    expect(events.length).toBeGreaterThan(0);
    const last = events[events.length - 1] as Record<string, unknown>;
    expect(last.error).toBe("boom");
  });
});
