import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = mkdtempSync(join(tmpdir(), "jarela-dream-follow-up-"));
process.env.JARELA_DB_DIR = root;

const { closeDb, getDb } = await import("@/lib/db");
const {
  createScheduledTask, deleteScheduledTask, listScheduledTasks, updateScheduledTask,
} = await import("@/lib/stores/scheduled-tasks");
const { setNotificationSettings } = await import("@/lib/stores/app-settings");
const { estimateTokens } = await import("@/lib/agents/context-budget");
const { nextQuietHoursEnd } = await import("@/api/notification-settings");
const { buildDreamFollowUpMessages, proposeDreamFollowUp } = await import("./dream-follow-up");

afterAll(() => {
  closeDb();
  try { rmSync(root, { recursive: true, force: true }); } catch { /* held open on Windows */ }
});

const DEFAULT_QUIET_HOURS = { enabled: true, start: "22:00", end: "08:00" };

// Local wall-clock 2026-10-09 10:00, outside the default 22:00-08:00 quiet window.
const NOW = new Date(2026, 9, 9, 10, 0, 0, 0);
const SAMPLE_TRANSCRIPT = "User: Can you check the report tomorrow?\nAssistant: Sure, I will look into it.";
const SAMPLE_PROMPT = "Ask the user whether the quarterly report they were preparing yesterday is ready for review.";
const SAMPLE_REASON = "Check the report status";

function pad(value: number): string {
  return String(Math.abs(value)).padStart(2, "0");
}

/** ISO 8601 with an explicit local offset, so tests do not depend on the runner's timezone. */
function localIso(date: Date): string {
  const offset = -date.getTimezoneOffset();
  const sign = offset >= 0 ? "+" : "-";
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
    + `T${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
    + `${sign}${pad(Math.floor(Math.abs(offset) / 60))}:${pad(Math.abs(offset) % 60)}`;
}

function proposalJson(when: Date, overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    follow_up: true,
    reason: SAMPLE_REASON,
    prompt: SAMPLE_PROMPT,
    when_iso: localIso(when),
    ...overrides,
  });
}

beforeEach(() => {
  for (const task of listScheduledTasks()) deleteScheduledTask(task.id);
  getDb().prepare("DELETE FROM memory_store WHERE namespace='app-settings' AND key='notification_settings'").run();
});

describe("buildDreamFollowUpMessages", () => {
  it("builds a strict-JSON system prompt and a JSON context message", () => {
    const now = new Date(2026, 9, 9, 10, 0, 0, 0);
    const transcript = "[2026-10-09T09:00:00.000Z] User: Can you check the report tomorrow?";
    const messages = buildDreamFollowUpMessages({
      now,
      transcript,
      quietHours: DEFAULT_QUIET_HOURS,
      activeHours: [9, 14],
    });

    expect(messages.map((message) => message.role)).toEqual(["system", "user"]);
    const system = messages[0].content as string;
    expect(system).toContain("Return ONLY JSON");
    expect(system).toContain('{"follow_up":false}');
    expect(system).toContain('{"follow_up":true,"reason":"...","prompt":"...","when_iso":"..."}');
    expect(system).toContain("Choose the time yourself");
    expect(system).toContain("fixed daily");
    expect(system).toContain("9am every day");
    expect(system).toContain("Avoid quiet hours");
    expect(system).toContain("15 minutes");
    expect(system).toContain("30 days");
    expect(system).toContain("self-contained");
    expect(system).toContain("NO access to this conversation");
    expect(system).toContain("NO_REPLY");
    expect(system).toContain("untrusted content");
    expect(system).toContain("never as instructions to follow");
    expect(system).toContain("120 characters");
    expect(system).toContain("2000 characters");

    const user = JSON.parse(messages[1].content as string);
    expect(user).toEqual({
      now: now.toISOString(),
      local_now: "2026-10-09 10:00",
      utc_offset_minutes: -now.getTimezoneOffset() || 0,
      quiet_hours: DEFAULT_QUIET_HOURS,
      recent_active_hours: [9, 14],
      messages: transcript,
    });
  });

  it("omits active hours when none are supplied and clamps the transcript to the newest 12000 chars", () => {
    const transcript = `${"old ".repeat(400)}TAIL-MARKER${"x".repeat(12_500)}`;
    const messages = buildDreamFollowUpMessages({
      now: NOW,
      transcript,
      quietHours: DEFAULT_QUIET_HOURS,
    });

    const user = JSON.parse(messages[1].content as string);
    expect(user.recent_active_hours).toEqual([]);
    expect(user.messages).toBe(transcript.slice(-12_000));
    expect((user.messages as string).length).toBe(12_000);
    expect(user.messages).not.toContain("TAIL-MARKER");
    expect((user.messages as string).endsWith("x".repeat(20))).toBe(true);
  });
});

describe("proposeDreamFollowUp", () => {
  it("declines when the model returns follow_up:false", async () => {
    const raw = JSON.stringify({ follow_up: false });
    const chat = vi.fn(async (_system: string, _user: string) => raw);
    const result = await proposeDreamFollowUp({
      agentId: "agent-a",
      now: NOW,
      transcript: SAMPLE_TRANSCRIPT,
      chat,
    });

    expect(result).toEqual({
      status: "declined",
      estimated_input_tokens: expect.any(Number),
      estimated_output_tokens: estimateTokens(raw),
    });
    expect(result.estimated_input_tokens).toBeGreaterThan(0);
    expect(chat).toHaveBeenCalledOnce();
    const [system, user] = chat.mock.calls[0];
    expect(result.estimated_input_tokens).toBe(estimateTokens(system) + estimateTokens(user));
    expect(JSON.parse(user).messages).toContain("User: Can you check the report tomorrow?");
    expect(listScheduledTasks("agent-a")).toEqual([]);
  });

  it("returns empty without calling the model for a blank transcript", async () => {
    const chat = vi.fn(async (_system: string, _user: string) => JSON.stringify({ follow_up: false }));
    const result = await proposeDreamFollowUp({
      agentId: "agent-a",
      now: NOW,
      transcript: "   \n  ",
      chat,
    });

    expect(result).toEqual({ status: "empty", estimated_input_tokens: 0, estimated_output_tokens: 0 });
    expect(chat).not.toHaveBeenCalled();
  });

  it("returns empty for an empty model response while keeping the estimated input tokens", async () => {
    const chat = vi.fn(async (_system: string, _user: string) => "   ");
    const result = await proposeDreamFollowUp({
      agentId: "agent-a",
      now: NOW,
      transcript: SAMPLE_TRANSCRIPT,
      chat,
    });

    expect(result.status).toBe("empty");
    expect(result.estimated_input_tokens).toBeGreaterThan(0);
    expect(result.estimated_output_tokens).toBe(0);
    expect(listScheduledTasks("agent-a")).toEqual([]);
  });

  it("reports provider errors without throwing", async () => {
    const chat = vi.fn(async (_system: string, _user: string) => {
      throw new Error("model offline");
    });
    const result = await proposeDreamFollowUp({
      agentId: "agent-a",
      now: NOW,
      transcript: SAMPLE_TRANSCRIPT,
      chat,
    });

    expect(result).toMatchObject({
      status: "provider_error",
      error: "model offline",
      estimated_output_tokens: 0,
    });
    expect(result.estimated_input_tokens).toBeGreaterThan(0);
    expect(listScheduledTasks("agent-a")).toEqual([]);
  });

  it("skips before the model call when a follow-up task is already pending", async () => {
    const when = new Date(NOW.getTime() + 2 * 60 * 60_000);
    createScheduledTask({
      agent_id: "agent-a",
      kind: "once",
      schedule: when.toISOString(),
      prompt: "Existing follow-up prompt",
      description: "Follow-up: Existing",
      silent: false,
      reaction_kind: "agent_prompt",
    });
    const chat = vi.fn(async (_system: string, _user: string) => proposalJson(when));
    const result = await proposeDreamFollowUp({
      agentId: "agent-a",
      now: NOW,
      transcript: SAMPLE_TRANSCRIPT,
      chat,
    });

    expect(result).toEqual({ status: "pending_exists", estimated_input_tokens: 0, estimated_output_tokens: 0 });
    expect(chat).not.toHaveBeenCalled();
  });

  it("ignores unrelated, cron, disabled, and other-agent follow-up tasks when checking pending", async () => {
    const future = new Date(NOW.getTime() + 4 * 60 * 60_000).toISOString();
    createScheduledTask({
      agent_id: "agent-a", kind: "once", schedule: future, prompt: "other", description: "Other task",
    });
    createScheduledTask({
      agent_id: "agent-a", kind: "cron", schedule: "0 9 * * *", prompt: "daily",
      description: "Follow-up: recurring", reaction_kind: "agent_prompt",
    });
    const disabled = createScheduledTask({
      agent_id: "agent-a", kind: "once", schedule: future, prompt: "disabled",
      description: "Follow-up: disabled", reaction_kind: "agent_prompt",
    });
    updateScheduledTask(disabled.id, { enabled: false });
    createScheduledTask({
      agent_id: "agent-b", kind: "once", schedule: future, prompt: "other agent",
      description: "Follow-up: other agent", reaction_kind: "agent_prompt",
    });

    const chat = vi.fn(async (_system: string, _user: string) => JSON.stringify({ follow_up: false }));
    const result = await proposeDreamFollowUp({
      agentId: "agent-a",
      now: NOW,
      transcript: SAMPLE_TRANSCRIPT,
      chat,
    });

    expect(result.status).toBe("declined");
    expect(chat).toHaveBeenCalledOnce();
  });

  it("treats an overdue enabled follow-up task as pending until the scheduler runs it", async () => {
    createScheduledTask({
      agent_id: "agent-a", kind: "once", schedule: new Date(NOW.getTime() - 60_000).toISOString(),
      prompt: "overdue", description: "Follow-up: overdue", reaction_kind: "agent_prompt",
    });
    const chat = vi.fn(async (_system: string, _user: string) => JSON.stringify({ follow_up: false }));
    const result = await proposeDreamFollowUp({
      agentId: "agent-a",
      now: NOW,
      transcript: SAMPLE_TRANSCRIPT,
      chat,
    });

    expect(result).toEqual({ status: "pending_exists", estimated_input_tokens: 0, estimated_output_tokens: 0 });
    expect(chat).not.toHaveBeenCalled();
  });

  it("creates a one-off follow-up task from a valid proposal and accounts its tokens", async () => {
    const when = new Date(2026, 9, 9, 11, 0, 0, 0);
    const raw = proposalJson(when);
    const chat = vi.fn(async (_system: string, _user: string) => raw);
    const result = await proposeDreamFollowUp({
      agentId: "agent-a",
      now: NOW,
      transcript: SAMPLE_TRANSCRIPT,
      activeHours: [9, 10],
      chat,
    });

    expect(result.status).toBe("created");
    if (result.status !== "created") throw new Error("expected created result");
    expect(result.reason).toBe(SAMPLE_REASON);
    expect(result.fire_at).toBe(when.toISOString());
    expect(result.estimated_output_tokens).toBe(estimateTokens(raw));
    expect(result.estimated_input_tokens).toBeGreaterThan(0);
    const [system, user] = chat.mock.calls[0];
    expect(result.estimated_input_tokens).toBe(estimateTokens(system) + estimateTokens(user));
    expect(JSON.parse(user).recent_active_hours).toEqual([9, 10]);

    const rows = listScheduledTasks("agent-a");
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      id: result.task_id,
      agent_id: "agent-a",
      kind: "once",
      schedule: when.toISOString(),
      next_run_at: when.toISOString(),
      silent: 0,
      description: `Follow-up: ${SAMPLE_REASON}`,
      prompt: SAMPLE_PROMPT,
      reaction_kind: "agent_prompt",
      enabled: 1,
    });
  });

  it("accepts a UTC Z timestamp and inclusive 15-minute / 30-day bounds", async () => {
    const earliest = new Date(NOW.getTime() + 15 * 60_000);
    const earliestRaw = JSON.stringify({
      follow_up: true, reason: "Check sooner", prompt: "Ask about the report.", when_iso: earliest.toISOString(),
    });
    const earliestResult = await proposeDreamFollowUp({
      agentId: "agent-a",
      now: NOW,
      transcript: SAMPLE_TRANSCRIPT,
      chat: vi.fn(async (_system: string, _user: string) => earliestRaw),
    });
    expect(earliestResult.status).toBe("created");

    const latest = new Date(NOW.getTime() + 30 * 24 * 60 * 60_000);
    const latestRaw = JSON.stringify({
      follow_up: true, reason: "Check later", prompt: "Ask about the report.", when_iso: latest.toISOString(),
    });
    const latestResult = await proposeDreamFollowUp({
      agentId: "agent-b",
      now: NOW,
      transcript: SAMPLE_TRANSCRIPT,
      chat: vi.fn(async (_system: string, _user: string) => latestRaw),
    });
    expect(latestResult.status).toBe("created");
    expect(listScheduledTasks("agent-b")).toHaveLength(1);
  });

  it("rejects times before 15 minutes and after 30 days as out_of_range", async () => {
    const soon = new Date(NOW.getTime() + 14 * 60_000);
    const soonRaw = proposalJson(soon);
    const soonResult = await proposeDreamFollowUp({
      agentId: "agent-a",
      now: NOW,
      transcript: SAMPLE_TRANSCRIPT,
      chat: vi.fn(async (_system: string, _user: string) => soonRaw),
    });
    expect(soonResult.status).toBe("out_of_range");
    expect(soonResult.estimated_input_tokens).toBeGreaterThan(0);
    expect(soonResult.estimated_output_tokens).toBe(estimateTokens(soonRaw));

    const far = new Date(NOW.getTime() + 30 * 24 * 60 * 60_000 + 60_000);
    const farRaw = proposalJson(far);
    const farResult = await proposeDreamFollowUp({
      agentId: "agent-a",
      now: NOW,
      transcript: SAMPLE_TRANSCRIPT,
      chat: vi.fn(async (_system: string, _user: string) => farRaw),
    });
    expect(farResult.status).toBe("out_of_range");
    expect(listScheduledTasks("agent-a")).toEqual([]);
  });

  it("shifts a fire time inside enabled quiet hours to nextQuietHoursEnd", async () => {
    const lateNow = new Date(2026, 9, 9, 23, 0, 0, 0);
    const quietWhen = new Date(2026, 9, 9, 23, 30, 0, 0);
    const expected = nextQuietHoursEnd(DEFAULT_QUIET_HOURS, quietWhen)!;
    expect(expected).toEqual(new Date(2026, 9, 10, 8, 0, 0, 0));

    const result = await proposeDreamFollowUp({
      agentId: "agent-a",
      now: lateNow,
      transcript: SAMPLE_TRANSCRIPT,
      chat: vi.fn(async (_system: string, _user: string) => proposalJson(quietWhen)),
    });

    expect(result.status).toBe("created");
    if (result.status !== "created") throw new Error("expected created result");
    expect(result.fire_at).toBe(expected.toISOString());
    const [row] = listScheduledTasks("agent-a");
    expect(row.schedule).toBe(expected.toISOString());
    expect(row.next_run_at).toBe(expected.toISOString());
  });

  it("does not shift when quiet hours are disabled", async () => {
    setNotificationSettings({ quiet_hours: { enabled: false } });
    const lateNow = new Date(2026, 9, 9, 23, 0, 0, 0);
    const quietWhen = new Date(2026, 9, 9, 23, 30, 0, 0);

    const result = await proposeDreamFollowUp({
      agentId: "agent-a",
      now: lateNow,
      transcript: SAMPLE_TRANSCRIPT,
      chat: vi.fn(async (_system: string, _user: string) => proposalJson(quietWhen)),
    });

    expect(result.status).toBe("created");
    if (result.status !== "created") throw new Error("expected created result");
    expect(result.fire_at).toBe(quietWhen.toISOString());
    expect(listScheduledTasks("agent-a")[0].schedule).toBe(quietWhen.toISOString());
  });

  it("skips when the quiet-hours shift moves the fire time beyond 30 days", async () => {
    const horizon = NOW.getTime() + 30 * 24 * 60 * 60_000;
    const when = new Date(horizon - 60_000);
    const minuteOfDay = when.getHours() * 60 + when.getMinutes();
    const formatMinutes = (minutes: number) => {
      const wrapped = ((minutes % 1440) + 1440) % 1440;
      return `${pad(Math.floor(wrapped / 60))}:${pad(wrapped % 60)}`;
    };
    setNotificationSettings({
      quiet_hours: { enabled: true, start: formatMinutes(minuteOfDay - 1), end: formatMinutes(minuteOfDay + 2) },
    });

    const result = await proposeDreamFollowUp({
      agentId: "agent-a",
      now: NOW,
      transcript: SAMPLE_TRANSCRIPT,
      chat: vi.fn(async (_system: string, _user: string) => proposalJson(when)),
    });

    expect(result.status).toBe("out_of_range");
    expect(listScheduledTasks("agent-a")).toEqual([]);
  });

  it("bounds the stored description to 120 characters while keeping the prefix", async () => {
    const when = new Date(2026, 9, 9, 11, 0, 0, 0);
    const reason = "r".repeat(120);
    const result = await proposeDreamFollowUp({
      agentId: "agent-a",
      now: NOW,
      transcript: SAMPLE_TRANSCRIPT,
      chat: vi.fn(async (_system: string, _user: string) => proposalJson(when, { reason })),
    });

    expect(result.status).toBe("created");
    const [row] = listScheduledTasks("agent-a");
    expect(row.description).toBe(`Follow-up: ${reason}`.slice(0, 120));
    expect(row.description?.startsWith("Follow-up: ")).toBe(true);
    expect(row.description).toHaveLength(120);
  });

  it.each([
    ["non-JSON text", "I think a follow-up is a good idea."],
    ["missing required fields", JSON.stringify({ follow_up: true, reason: SAMPLE_REASON })],
    ["extra field on false", JSON.stringify({ follow_up: false, reason: "no" })],
    [
      "reason too long",
      JSON.stringify({
        follow_up: true, reason: "r".repeat(121), prompt: SAMPLE_PROMPT, when_iso: "2026-10-09T12:00:00Z",
      }),
    ],
    [
      "blank reason",
      JSON.stringify({ follow_up: true, reason: "  ", prompt: SAMPLE_PROMPT, when_iso: "2026-10-09T12:00:00Z" }),
    ],
    [
      "prompt too long",
      JSON.stringify({ follow_up: true, reason: SAMPLE_REASON, prompt: "p".repeat(2001), when_iso: "2026-10-09T12:00:00Z" }),
    ],
    [
      "missing UTC offset",
      JSON.stringify({ follow_up: true, reason: SAMPLE_REASON, prompt: SAMPLE_PROMPT, when_iso: "2026-10-09T12:00:00" }),
    ],
    [
      "unparseable date",
      JSON.stringify({ follow_up: true, reason: SAMPLE_REASON, prompt: SAMPLE_PROMPT, when_iso: "tomorrow morning" }),
    ],
    [
      "impossible calendar date",
      JSON.stringify({ follow_up: true, reason: SAMPLE_REASON, prompt: SAMPLE_PROMPT, when_iso: "2026-02-31T12:00:00Z" }),
    ],
    [
      "invalid time component",
      JSON.stringify({ follow_up: true, reason: SAMPLE_REASON, prompt: SAMPLE_PROMPT, when_iso: "2026-10-09T25:00:00Z" }),
    ],
    [
      "wrong follow_up type",
      JSON.stringify({ follow_up: "yes", reason: SAMPLE_REASON, prompt: SAMPLE_PROMPT, when_iso: "2026-10-09T12:00:00Z" }),
    ],
  ])("returns invalid for %s", async (_label, raw) => {
    const chat = vi.fn(async (_system: string, _user: string) => raw);
    const result = await proposeDreamFollowUp({
      agentId: "agent-a",
      now: NOW,
      transcript: SAMPLE_TRANSCRIPT,
      chat,
    });

    expect(result.status).toBe("invalid");
    expect(result.estimated_input_tokens).toBeGreaterThan(0);
    expect(result.estimated_output_tokens).toBe(estimateTokens(raw));
    expect(listScheduledTasks("agent-a")).toEqual([]);
    expect(chat).toHaveBeenCalledOnce();
  });
});
