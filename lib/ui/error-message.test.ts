import { beforeEach, describe, it, expect, vi } from "vitest";
import { friendlyErrorTitle, reportError } from "./error-message";

const pushErrorToastMock = vi.hoisted(() => vi.fn());

vi.mock("./error-report", () => ({
  pushErrorToast: pushErrorToastMock,
}));

beforeEach(() => {
  pushErrorToastMock.mockClear();
});

describe("friendlyErrorTitle", () => {
  it("falls back when error is null or unknown shape", () => {
    expect(friendlyErrorTitle(null, "Save failed")).toBe("Save failed");
    expect(friendlyErrorTitle({}, "Save failed")).toBe("Save failed");
    expect(friendlyErrorTitle("random text", "Save failed")).toBe("Save failed");
  });

  it("maps HTTP status from .status", () => {
    expect(friendlyErrorTitle({ status: 401 }, "X")).toBe("Not authorized");
    expect(friendlyErrorTitle({ status: 403 }, "X")).toBe("Not authorized");
    expect(friendlyErrorTitle({ status: 404 }, "X")).toBe("Not found");
    expect(friendlyErrorTitle({ status: 423 }, "X")).toBe("Locked");
    expect(friendlyErrorTitle({ status: 429 }, "X")).toBe("Too many requests");
    expect(friendlyErrorTitle({ status: 502 }, "X")).toBe("Server error");
  });

  it("maps HTTP status parsed from error message", () => {
    const err = new Error("Request failed (503 Service Unavailable)");
    expect(friendlyErrorTitle(err, "X")).toBe("Server error");
  });

  it("recognises abort errors", () => {
    expect(friendlyErrorTitle({ name: "AbortError" }, "X")).toBe("Cancelled");
    expect(friendlyErrorTitle({ code: "ABORT_ERR" }, "X")).toBe("Cancelled");
  });

  it("recognises network errors", () => {
    expect(friendlyErrorTitle(new TypeError("Failed to fetch"), "X")).toBe("Network unreachable");
    expect(friendlyErrorTitle({ code: "ECONNREFUSED" }, "X")).toBe("Network unreachable");
    expect(friendlyErrorTitle({ message: "fetch failed" }, "X")).toBe("Network unreachable");
  });

  it("uses fallback for unknown 4xx outside the named set", () => {
    expect(friendlyErrorTitle({ status: 418 }, "Save failed")).toBe("Request rejected");
  });

  it("delegates to the shared classifier for known error codes", () => {
    expect(friendlyErrorTitle({ code: "rate_limited" }, "X")).toBe("Rate limited");
    expect(friendlyErrorTitle({ status: 401, code: "auth_failed" }, "X")).toBe("Credential rejected");
  });
});

describe("reportError", () => {
  it("forwards the classified title, summary, error, and context to pushErrorToast", () => {
    const error = { status: 404 };
    reportError({
      error,
      fallbackTitle: "Couldn't load",
      summary: "The item wasn't found.",
      context: { panel: "tasks", action: "load" },
    });

    expect(pushErrorToastMock).toHaveBeenCalledExactlyOnceWith({
      title: "Not found",
      summary: "The item wasn't found.",
      error,
      context: { panel: "tasks", action: "load" },
    });
  });
});
