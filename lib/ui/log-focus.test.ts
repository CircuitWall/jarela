import { afterEach, describe, expect, it, vi } from "vitest";
import {
  MAX_LOG_FOCUS_QUERY_LENGTH,
  _resetLogFocusForTest,
  consumePendingLogFocus,
  focusLogs,
  subscribeLogFocus,
} from "./log-focus";

afterEach(() => {
  _resetLogFocusForTest();
});

describe("log focus store", () => {
  it("keeps a pending query for a panel that mounts after navigation", () => {
    focusLogs("req-123");
    expect(consumePendingLogFocus()).toBe("req-123");
    expect(consumePendingLogFocus()).toBeNull();
  });

  it("returns null when nothing is pending", () => {
    expect(consumePendingLogFocus()).toBeNull();
  });

  it("delivers live updates to mounted subscribers", () => {
    const listener = vi.fn();
    subscribeLogFocus(listener);

    focusLogs("timeout");

    expect(listener).toHaveBeenCalledExactlyOnceWith("timeout");
    expect(consumePendingLogFocus()).toBeNull();
  });

  it("replaces an older pending query with the latest one", () => {
    focusLogs("first");
    focusLogs("second");
    expect(consumePendingLogFocus()).toBe("second");
  });

  it("trims input and ignores empty or whitespace-only queries", () => {
    const listener = vi.fn();
    subscribeLogFocus(listener);

    focusLogs("  spaced  ");
    expect(listener.mock.calls).toEqual([["spaced"]]);
    expect(consumePendingLogFocus()).toBeNull();

    focusLogs("existing");
    focusLogs("");
    focusLogs("   \t\n ");
    expect(listener.mock.calls).toEqual([["spaced"], ["existing"]]);
    expect(consumePendingLogFocus()).toBeNull();
  });

  it("bounds long queries to the maximum length", () => {
    const listener = vi.fn();
    subscribeLogFocus(listener);
    const long = `  ${"x".repeat(400)}  `;

    focusLogs(long);

    expect(listener).toHaveBeenCalledExactlyOnceWith("x".repeat(MAX_LOG_FOCUS_QUERY_LENGTH));
    expect(consumePendingLogFocus()).toBeNull();
  });

  it("notifies every subscriber with a copied snapshot", () => {
    const calls: string[] = [];
    const late = vi.fn((query: string) => calls.push(`late:${query}`));
    let unsubscribeFirst: (() => void) | undefined;
    unsubscribeFirst = subscribeLogFocus((query) => {
      calls.push(`first:${query}`);
      unsubscribeFirst?.();
      subscribeLogFocus(late);
    });
    const second = vi.fn((query: string) => calls.push(`second:${query}`));
    subscribeLogFocus(second);

    focusLogs("abc");

    expect(calls).toEqual(["first:abc", "second:abc"]);
    expect(late).not.toHaveBeenCalled();
  });

  it("stops delivering after unsubscribe", () => {
    const listener = vi.fn();
    const unsubscribe = subscribeLogFocus(listener);
    unsubscribe();
    unsubscribe();

    focusLogs("after");

    expect(listener).not.toHaveBeenCalled();
  });

  it("isolates listener errors from other listeners", () => {
    const healthy = vi.fn();
    subscribeLogFocus(() => {
      throw new Error("broken panel");
    });
    subscribeLogFocus(healthy);

    expect(() => focusLogs("still-delivered")).not.toThrow();
    expect(healthy).toHaveBeenCalledExactlyOnceWith("still-delivered");
  });

  it("reset helper clears pending state and subscribers", () => {
    const listener = vi.fn();
    subscribeLogFocus(listener);
    focusLogs("pending");

    _resetLogFocusForTest();

    expect(consumePendingLogFocus()).toBeNull();
    focusLogs("fresh");
    expect(listener).toHaveBeenCalledTimes(1);
    expect(consumePendingLogFocus()).toBe("fresh");
  });

  it("stores a pending query when no panel is mounted and clears it after live delivery", () => {
    focusLogs("pending-only");
    expect(consumePendingLogFocus()).toBe("pending-only");
    const listener = vi.fn();
    const unsubscribe = subscribeLogFocus(listener);
    focusLogs("live");
    expect(listener).toHaveBeenCalledWith("live");
    expect(consumePendingLogFocus()).toBeNull();
    unsubscribe();
  });
});
