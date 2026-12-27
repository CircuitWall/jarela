// @vitest-environment jsdom
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { ScheduledTasksPanel } from "./ScheduledTasksPanel";

const mocks = vi.hoisted(() => ({ list: vi.fn(), update: vi.fn() }));
vi.mock("@/hooks/useDeepLinkScroll", () => ({ useDeepLinkScroll: vi.fn() }));
vi.mock("./WatchersSection", () => ({ WatchersSection: () => null }));
vi.mock("@/lib/ui/error-report", () => ({ pushErrorToast: vi.fn() }));
vi.mock("@/api/client", () => ({
  api: {
    scheduledTasks: { list: mocks.list, update: mocks.update },
    agents: { list: async () => [] },
    models: { list: async () => [] },
  },
}));

const baseTask = {
  id: "task-1",
  agent_id: "agent-1",
  prompt: "Original prompt",
  description: null,
  kind: "cron",
  schedule: "0 9 * * *",
  enabled: true,
  silent: false,
  reaction_kind: "script",
  reaction_script: null,
  reaction_script_args: null,
  next_run_at: "2030-01-01T00:00:00Z",
  last_run_at: null,
  last_error: null,
  attempt_count: 0,
};

it("keeps validation local and preserves the scheduled task update contract", async () => {
  mocks.list.mockResolvedValue([{ ...baseTask }]);
  render(<ScheduledTasksPanel />);
  fireEvent.click(await screen.findByText("Original prompt"));
  fireEvent.click(screen.getByRole("button", { name: "Edit", exact: true }));
  const prompt = screen.getByDisplayValue("Original prompt");
  fireEvent.change(prompt, { target: { value: "  " } });
  fireEvent.click(screen.getByRole("button", { name: "Save", exact: true }));
  expect(screen.getByText("Prompt cannot be empty.")).toBeTruthy();
  expect(mocks.update).not.toHaveBeenCalled();

  fireEvent.change(prompt, { target: { value: " Updated prompt " } });
  fireEvent.click(screen.getByRole("button", { name: "Save", exact: true }));
  await waitFor(() => expect(mocks.update).toHaveBeenCalledWith("task-1", {
    agent_id: "agent-1",
    prompt: "Updated prompt",
    description: null,
    kind: "cron",
    schedule: "0 9 * * *",
    enabled: true,
    silent: false,
  }));
  await waitFor(() => expect(mocks.list).toHaveBeenCalledTimes(2));
});

it("shows retrying attempt count and the last error on the task card", async () => {
  mocks.list.mockResolvedValue([{
    ...baseTask,
    id: "task-retry",
    prompt: "Follow up on the report",
    attempt_count: 2,
    last_error: "LLM unavailable",
  }]);
  render(<ScheduledTasksPanel />);

  const retry = await screen.findByText("retrying (2): LLM unavailable");
  expect(retry.getAttribute("title")).toBe("LLM unavailable");
});

it("labels an exhausted or paused task as a last error rather than retrying", async () => {
  mocks.list.mockResolvedValue([{
    ...baseTask,
    id: "task-exhausted",
    prompt: "Exhausted follow-up",
    enabled: false,
    attempt_count: 6,
    last_error: "LLM unavailable",
    next_run_at: "2020-01-01T00:00:00Z",
  }]);
  render(<ScheduledTasksPanel />);

  const retry = await screen.findByText("last error: LLM unavailable");
  expect(retry.getAttribute("title")).toBe("LLM unavailable");
});
