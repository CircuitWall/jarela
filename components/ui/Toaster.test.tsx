// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { Toaster } from "./Toaster";
import {
  _resetLogFocusForTest,
  consumePendingLogFocus,
  subscribeLogFocus,
} from "@/lib/ui/log-focus";

const mocks = vi.hoisted(() => ({
  toasts: [] as Array<Record<string, unknown>>,
  dispatch: vi.fn(),
  dismiss: vi.fn(),
}));

vi.mock("@/lib/ui/toasts", () => ({
  dismissToast: mocks.dismiss,
  useToasts: () => mocks.toasts,
}));

vi.mock("@/contexts/AppContext", () => ({
  useAppContext: () => ({ state: { activeTab: "chat" }, dispatch: mocks.dispatch }),
}));

describe("Toaster notification actions", () => {
  beforeEach(() => {
    _resetLogFocusForTest();
    mocks.toasts = [{
      id: "toast-1",
      kind: "info",
      source: "run",
      sourceLabel: "Reply",
      title: "Agent replied",
      body: "A response is ready.",
      agent_id: "agent-1",
      thread_id: "thread-1",
      created_at: 1,
      ttl: 0,
    }];
    mocks.dispatch.mockReset();
    mocks.dismiss.mockReset();
  });

  afterEach(() => {
    vi.useRealTimers();
    _resetLogFocusForTest();
  });

  it("uses a standalone native button to open a toast", () => {
    const { container } = render(<Toaster />);

    const openButton = screen.getByRole("button", { name: "Open notification: Agent replied" });
    const dismissButton = screen.getByRole("button", { name: "Dismiss" });
    expect(openButton.tagName).toBe("BUTTON");
    expect(openButton.contains(dismissButton)).toBe(false);
    expect(container.querySelectorAll("button button")).toHaveLength(0);
  });

  it("pauses the remaining lifetime on hover without restarting the full duration", () => {
    vi.useFakeTimers();
    mocks.toasts[0].ttl = 1000;
    const { container } = render(<Toaster />);
    const card = container.querySelector(".pointer-events-auto")!;
    act(() => vi.advanceTimersByTime(400));
    fireEvent.mouseEnter(card);
    act(() => vi.advanceTimersByTime(2000));
    expect(mocks.dismiss).not.toHaveBeenCalled();
    fireEvent.mouseLeave(card);
    act(() => vi.advanceTimersByTime(599));
    expect(mocks.dismiss).not.toHaveBeenCalled();
    act(() => vi.advanceTimersByTime(201));
    expect(mocks.dismiss).toHaveBeenCalledWith("toast-1");
  });

  it("expands error details from Read more without navigating or dismissing the toast", () => {
    mocks.toasts[0].kind = "error";
    mocks.toasts[0].details = "Synthetic error details";
    render(<Toaster />);
    const toggle = screen.getByRole("button", { name: "Read more" });
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(toggle);
    expect(screen.getByText("Synthetic error details")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Show less" }).getAttribute("aria-expanded")).toBe("true");
    expect(mocks.dispatch).not.toHaveBeenCalled();
    expect(mocks.dismiss).not.toHaveBeenCalled();
  });

  it("shows an occurrence count for a repeated error toast", () => {
    mocks.toasts[0].kind = "error";
    mocks.toasts[0].details = "Synthetic error details";
    mocks.toasts[0].occurrences = 3;
    render(<Toaster />);

    const count = screen.getByText("×3");
    expect(count.getAttribute("title")).toBe("Occurred 3 times");
    expect(screen.queryByText("×1")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Read more" }));
    expect(screen.getByText("Synthetic error details")).toBeTruthy();
    expect(mocks.dispatch).not.toHaveBeenCalled();
    expect(mocks.dismiss).not.toHaveBeenCalled();
  });

  it("hides the occurrence count for a single toast", () => {
    mocks.toasts[0].occurrences = 1;
    render(<Toaster />);
    expect(screen.queryByText(/^×\d+$/)).toBeNull();
  });

  it("hides Open logs when an error toast has no request id", () => {
    mocks.toasts[0].kind = "error";
    mocks.toasts[0].details = "Synthetic error details";
    render(<Toaster />);
    fireEvent.click(screen.getByRole("button", { name: "Read more" }));
    expect(screen.getByText("Synthetic error details")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Open logs" })).toBeNull();
  });

  it("shows Open logs only after expanding an error toast with a request id", () => {
    mocks.toasts[0].kind = "error";
    mocks.toasts[0].requestId = "req-123";
    render(<Toaster />);

    expect(screen.queryByRole("button", { name: "Open logs" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Read more" }));
    expect(screen.getByRole("button", { name: "Open logs" })).toBeTruthy();
  });

  it("navigates to Settings > Logs, focuses logs, and dismisses the toast from Open logs", () => {
    vi.useFakeTimers();
    mocks.toasts[0].kind = "error";
    mocks.toasts[0].requestId = "req-123";
    mocks.toasts[0].details = "Synthetic error details";
    mocks.toasts[0].reportInput = { title: "Synthetic", error: new Error("Synthetic") };
    const listener = vi.fn();
    subscribeLogFocus(listener);

    render(<Toaster />);
    fireEvent.click(screen.getByRole("button", { name: "Read more" }));
    expect(screen.getByRole("button", { name: "Copy report" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Report this issue" })).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Open logs" }));

    expect(mocks.dispatch.mock.calls).toEqual([
      [{ type: "SET_TAB", tab: "settings" }],
      [{ type: "SET_SELECTION", tab: "settings", itemId: "logs" }],
    ]);
    expect(listener).toHaveBeenCalledExactlyOnceWith("req-123");
    expect(consumePendingLogFocus()).toBeNull();
    expect(mocks.dismiss).not.toHaveBeenCalled();

    act(() => vi.advanceTimersByTime(200));
    expect(mocks.dismiss).toHaveBeenCalledWith("toast-1");
  });
});