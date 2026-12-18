// @vitest-environment jsdom
import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { LogsPanel } from "./LogsPanel";
import {
  _resetLogFocusForTest,
  consumePendingLogFocus,
  focusLogs,
} from "@/lib/ui/log-focus";

class LogSource {
  static instances: LogSource[] = [];
  onopen: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onmessage: ((event: MessageEvent) => void) | null = null;
  close = vi.fn();

  constructor(readonly url: string) {
    LogSource.instances.push(this);
  }

  send(seq: number, text: string, level = "info") {
    this.onmessage?.(new MessageEvent("message", {
      data: JSON.stringify({ seq, ts: seq, level, text }),
    }));
  }
}

afterEach(() => {
  LogSource.instances = [];
  _resetLogFocusForTest();
  vi.unstubAllGlobals();
});

it("deduplicates replayed entries and resumes from the cursor without losing filters", () => {
  vi.stubGlobal("EventSource", LogSource);
  const { unmount } = render(<LogsPanel />);
  const first = LogSource.instances[0];
  act(() => {
    first.onopen?.();
    first.send(1, "first entry");
    first.send(1, "duplicate entry");
    first.send(2, "second entry", "warn");
  });
  expect(screen.queryByText("duplicate entry")).toBeNull();
  fireEvent.change(screen.getByPlaceholderText("grep…"), { target: { value: "second" } });
  expect(screen.queryByText("first entry")).toBeNull();

  fireEvent.click(screen.getByTitle("Pause streaming"));
  expect(first.close).toHaveBeenCalledTimes(1);
  fireEvent.click(screen.getByTitle("Resume streaming"));
  expect(LogSource.instances[1].url).toBe("/api/v1/logs?since=2");
  expect(screen.getByText("second entry")).toBeTruthy();

  fireEvent.click(screen.getByTitle("Clear locally (server ring keeps the entries)"));
  fireEvent.click(screen.getByTitle("Pause streaming"));
  fireEvent.click(screen.getByTitle("Resume streaming"));
  const last = LogSource.instances[2];
  expect(last.url).toBe("/api/v1/logs");
  unmount();
  expect(last.close).toHaveBeenCalledTimes(1);
});

it("applies a pending log focus on mount and filters matching request-id entries", () => {
  vi.stubGlobal("EventSource", LogSource);
  focusLogs("req-pending-42");
  render(<LogsPanel />);

  const search = screen.getByPlaceholderText("grep…") as HTMLInputElement;
  expect(search.value).toBe("req-pending-42");
  expect(consumePendingLogFocus()).toBeNull();

  const source = LogSource.instances[0];
  act(() => {
    source.send(1, "GET /api/v1/agents 500 request_id=req-pending-42", "error");
    source.send(2, "GET /api/v1/agents 200 request_id=other", "info");
  });
  expect(screen.getByText(/request_id=req-pending-42/)).toBeTruthy();
  expect(screen.queryByText(/request_id=other/)).toBeNull();
});

it("applies live focus updates to a mounted panel, filters entries, and resumes streaming", () => {
  vi.stubGlobal("EventSource", LogSource);
  const { unmount } = render(<LogsPanel />);
  const first = LogSource.instances[0];
  act(() => {
    first.send(1, "before focus request_id=req-1", "info");
    first.send(2, "before focus request_id=req-2", "error");
  });

  fireEvent.click(screen.getByTitle("Pause streaming"));
  expect(first.close).toHaveBeenCalledTimes(1);
  expect(screen.queryByTitle("Pause streaming")).toBeNull();

  act(() => focusLogs("req-2"));

  expect((screen.getByPlaceholderText("grep…") as HTMLInputElement).value).toBe("req-2");
  expect(LogSource.instances).toHaveLength(2);
  expect(screen.getByTitle("Pause streaming")).toBeTruthy();
  expect(screen.getByText(/request_id=req-2/)).toBeTruthy();
  expect(screen.queryByText(/request_id=req-1/)).toBeNull();

  unmount();
  act(() => focusLogs("after-unmount"));
  expect(LogSource.instances).toHaveLength(2);
});
