// @vitest-environment jsdom
import { act, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  clearUnreadForAgent,
  dismissToast,
  pushToast,
  useToasts,
  useUnreadCount,
  type Toast,
} from "./toasts";

type ToastInput = Omit<Toast, "id" | "created_at">;

const createdIds: string[] = [];

function baseToast(overrides: Partial<ToastInput> = {}): ToastInput {
  return {
    kind: "error",
    source: "system",
    sourceLabel: "Error",
    title: "Save failed",
    body: "The item wasn't saved.",
    agent_id: null,
    thread_id: null,
    ttl: 0,
    ...overrides,
  };
}

function useToastStore() {
  return { toasts: useToasts(), unread: useUnreadCount() };
}

function push(overrides: Partial<ToastInput> = {}): string {
  let id = "";
  act(() => {
    id = pushToast(baseToast(overrides));
  });
  createdIds.push(id);
  return id;
}

afterEach(() => {
  act(() => {
    for (const id of createdIds) dismissToast(id);
  });
  createdIds.length = 0;
  act(() => {
    clearUnreadForAgent(null);
    clearUnreadForAgent("agent-1");
  });
  vi.useRealTimers();
});

describe("pushToast lifecycle", () => {
  it("creates toasts with occurrences defaulting to 1 and increments unread once per toast", () => {
    const { result } = renderHook(useToastStore);
    const first = push({ kind: "info", title: "First", agent_id: "agent-1" });
    const second = push({ kind: "info", title: "Second", agent_id: "agent-1", occurrences: 3 });

    expect(result.current.toasts.map((t) => t.id)).toEqual([first, second]);
    expect(result.current.toasts.map((t) => t.occurrences)).toEqual([1, 3]);
    expect(result.current.unread).toBe(2);
  });

  it("dedupes repeated error notifications into one toast and increments occurrences", () => {
    const { result } = renderHook(useToastStore);
    const firstId = push({ dedupeKey: "error:save|http_500", title: "Save failed" });
    expect(result.current.toasts).toHaveLength(1);
    expect(result.current.toasts[0]).toMatchObject({ id: firstId, occurrences: 1 });
    expect(result.current.unread).toBe(1);

    const secondId = push({ dedupeKey: "error:save|http_500", title: "Save failed", occurrences: 99 });
    const thirdId = push({ dedupeKey: "error:save|http_500", title: "Save failed" });

    expect(secondId).toBe(firstId);
    expect(thirdId).toBe(firstId);
    expect(result.current.toasts).toHaveLength(1);
    expect(result.current.toasts[0]).toMatchObject({ id: firstId, occurrences: 3 });
    expect(result.current.unread).toBe(1);
  });

  it("updates the existing toast in place for a matching explicit dedupe key", () => {
    const { result } = renderHook(useToastStore);
    const firstId = push({ kind: "error", dedupeKey: "custom-key", title: "First failure", body: "First body" });
    const secondId = push({ kind: "error", dedupeKey: "custom-key", title: "Second failure", body: "Second body" });

    expect(secondId).toBe(firstId);
    expect(result.current.toasts).toHaveLength(1);
    expect(result.current.toasts[0]).toMatchObject({
      id: firstId,
      kind: "error",
      title: "Second failure",
      body: "Second body",
      occurrences: 2,
    });
  });

  it("resets occurrences to 1 when a non-error toast replaces a deduped toast", () => {
    const { result } = renderHook(useToastStore);
    const key = "health:llm:Example";
    const errorId = push({ kind: "error", dedupeKey: key, title: "Example is failing" });
    push({ kind: "error", dedupeKey: key, title: "Example is failing" });
    push({ kind: "error", dedupeKey: key, title: "Example is failing" });
    expect(result.current.toasts[0].occurrences).toBe(3);

    const recoveredId = push({ kind: "success", dedupeKey: key, title: "Example recovered", ttl: 6000 });
    expect(recoveredId).toBe(errorId);
    expect(result.current.toasts).toHaveLength(1);
    expect(result.current.toasts[0]).toMatchObject({
      id: errorId,
      kind: "success",
      title: "Example recovered",
      occurrences: 1,
    });

    const refreshedId = push({ kind: "success", dedupeKey: key, title: "Example recovered again", ttl: 6000 });
    expect(refreshedId).toBe(errorId);
    expect(result.current.toasts[0]).toMatchObject({ occurrences: 1, title: "Example recovered again" });
    expect(result.current.unread).toBe(1);
  });

  it("auto-dismisses a toast after its ttl", () => {
    vi.useFakeTimers();
    const { result } = renderHook(useToastStore);
    push({ kind: "info", title: "Temporary", ttl: 1000 });
    expect(result.current.toasts).toHaveLength(1);

    act(() => { vi.advanceTimersByTime(999); });
    expect(result.current.toasts).toHaveLength(1);

    act(() => { vi.advanceTimersByTime(1); });
    expect(result.current.toasts).toHaveLength(0);
  });

  it("restarts the dismiss timer when a deduped error updates the toast", () => {
    vi.useFakeTimers();
    const { result } = renderHook(useToastStore);
    push({ kind: "error", dedupeKey: "error:save", title: "Save failed", ttl: 1000 });

    act(() => { vi.advanceTimersByTime(700); });
    push({ kind: "error", dedupeKey: "error:save", title: "Save failed", ttl: 1000 });

    act(() => { vi.advanceTimersByTime(700); });
    expect(result.current.toasts).toHaveLength(1);
    expect(result.current.toasts[0].occurrences).toBe(2);

    act(() => { vi.advanceTimersByTime(300); });
    expect(result.current.toasts).toHaveLength(0);
  });

  it("keeps sticky toasts until explicitly dismissed", () => {
    vi.useFakeTimers();
    const { result } = renderHook(useToastStore);
    push({ kind: "info", title: "Sticky", ttl: 0 });

    act(() => { vi.advanceTimersByTime(60_000); });
    expect(result.current.toasts).toHaveLength(1);
  });
});
