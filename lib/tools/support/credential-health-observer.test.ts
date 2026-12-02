import { beforeEach, describe, expect, it } from "vitest";
import {
  __resetCredentialHealthForTests,
  getCredentialHealth,
} from "@/lib/stores/integration-health";
import { detectAuthFailure, observeToolOutcome } from "./credential-health-observer";

beforeEach(() => {
  __resetCredentialHealthForTests();
});

describe("detectAuthFailure", () => {
  it("detects a 401 carried on an Error together with authentication context", () => {
    const failure = detectAuthFailure(new Error("GitHub request failed: 401 Bad credentials"));
    expect(failure).toEqual({
      statusCode: 401,
      message: "GitHub request failed: 401 Bad credentials",
    });
  });

  it("detects a 403 status", () => {
    expect(detectAuthFailure("HTTP 403: Forbidden")).toMatchObject({ statusCode: 403 });
  });

  it.each([
    "unauthorized",
    "bad credentials",
    "invalid token",
    "invalid credentials",
    "token expired",
    "credential expired",
  ])("detects the auth phrase %j without a status code", (message) => {
    expect(detectAuthFailure(new Error(message))).toEqual({ statusCode: null, message });
  });

  it("extracts the status from a parsed JSON object's message", () => {
    expect(detectAuthFailure({ error: "GitHub 401: Bad credentials" })).toEqual({
      statusCode: 401,
      message: "GitHub 401: Bad credentials",
    });
  });

  it("ignores plain 404 and 500 failures", () => {
    expect(detectAuthFailure(new Error("HTTP 404: Not Found"))).toBeNull();
    expect(detectAuthFailure("HTTP 500: Internal Server Error")).toBeNull();
    expect(detectAuthFailure({ error: "GitHub 500: Internal Server Error" })).toBeNull();
  });

  it("ignores ordinary results and unrelated errors", () => {
    expect(detectAuthFailure(JSON.stringify({ ok: true, items: [1, 2, 3] }))).toBeNull();
    expect(detectAuthFailure(new Error("ECONNRESET"))).toBeNull();
    expect(detectAuthFailure(null)).toBeNull();
    expect(detectAuthFailure({ total_count: 403 })).toBeNull();
  });
});

describe("observeToolOutcome", () => {
  it("records invalid when a tool throws an authentication error", () => {
    observeToolOutcome("obs-throw-401", { ok: false, error: new Error("HTTP 401 Unauthorized") });
    expect(getCredentialHealth("obs-throw-401")).toMatchObject({
      state: "invalid",
      source: "tool",
      status_code: 401,
    });
  });

  it("records invalid when an auth failure is returned as a normal result", () => {
    observeToolOutcome("obs-return-401", {
      ok: true,
      result: { error: "GitHub 401: Bad credentials" },
    });
    expect(getCredentialHealth("obs-return-401")).toMatchObject({
      state: "invalid",
      source: "tool",
      status_code: 401,
      message: "GitHub 401: Bad credentials",
    });
  });

  it("records invalid when the auth failure is a JSON-stringified result", () => {
    observeToolOutcome("obs-json-401", {
      ok: true,
      result: JSON.stringify({ error: "GitHub 401: Bad credentials" }),
    });
    expect(getCredentialHealth("obs-json-401")).toMatchObject({
      state: "invalid",
      status_code: 401,
    });
  });

  it("ignores non-auth failures", () => {
    observeToolOutcome("obs-404", { ok: false, error: new Error("HTTP 404: Not Found") });
    expect(getCredentialHealth("obs-404").state).toBe("unverified");
  });

  it("ignores async receipts", () => {
    observeToolOutcome("obs-receipt", { ok: false, error: new Error("HTTP 401 Unauthorized") });
    expect(getCredentialHealth("obs-receipt").state).toBe("invalid");

    observeToolOutcome("obs-receipt", {
      ok: true,
      result: JSON.stringify({ ok: true, async: true, key: "op-1", tool: "github_search" }),
    });
    expect(getCredentialHealth("obs-receipt").state).toBe("invalid");
  });

  it("clears an invalid record after a later success", () => {
    observeToolOutcome("obs-clear", { ok: false, error: new Error("HTTP 401 Unauthorized") });
    expect(getCredentialHealth("obs-clear").state).toBe("invalid");

    observeToolOutcome("obs-clear", { ok: true, result: JSON.stringify({ ok: true, items: [] }) });
    expect(getCredentialHealth("obs-clear")).toMatchObject({
      state: "verified",
      source: "tool",
      status_code: null,
      message: null,
    });
  });

  it("never throws, even when the inspected value is hostile", () => {
    const hostile: Record<string, unknown> = {};
    Object.defineProperty(hostile, "error", {
      enumerable: true,
      get() {
        throw new Error("observer should swallow this");
      },
    });

    expect(() => observeToolOutcome("obs-hostile-ok", { ok: true, result: hostile })).not.toThrow();
    expect(() => observeToolOutcome("obs-hostile-err", { ok: false, error: hostile })).not.toThrow();
  });
});
