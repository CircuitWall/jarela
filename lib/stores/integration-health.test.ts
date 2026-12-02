import { beforeEach, describe, expect, it, vi } from "vitest";

const memory = vi.hoisted(() => ({
  rows: new Map<string, string>(),
  getMemory: vi.fn((namespace: string, key: string) => {
    const value = memory.rows.get(`${namespace}:${key}`);
    return value === undefined ? null : { value };
  }),
  putMemory: vi.fn((namespace: string, key: string, value: unknown) => {
    memory.rows.set(`${namespace}:${key}`, JSON.stringify(value));
  }),
  deleteMemory: vi.fn((namespace: string, key: string) => {
    return memory.rows.delete(`${namespace}:${key}`);
  }),
}));

vi.mock("@/lib/stores/memory", () => ({
  getMemory: memory.getMemory,
  putMemory: memory.putMemory,
  deleteMemory: memory.deleteMemory,
}));

const health = await import("./integration-health");

beforeEach(() => {
  memory.rows.clear();
  memory.getMemory.mockClear();
  memory.putMemory.mockClear();
  health.__resetCredentialHealthForTests();
});

describe("getCredentialHealth", () => {
  it("reports unverified when nothing has been recorded", () => {
    expect(health.getCredentialHealth("github")).toEqual({
      state: "unverified",
      checked_at: null,
      source: null,
      status_code: null,
      message: null,
    });
  });

  it("reports unverified for a malformed stored record", () => {
    memory.rows.set("integration_health:github", "{not json");
    expect(health.getCredentialHealth("github").state).toBe("unverified");
  });
});

describe("recordCredentialFailure", () => {
  it("persists an invalid state with provenance and a sanitized message", () => {
    const result = health.recordCredentialFailure("github", {
      source: "tool",
      statusCode: 401,
      message: "GitHub 401: Bad credentials token=ghp_abcdefghijklmnopqrstuvwxyz0123456789",
    });

    expect(result.state).toBe("invalid");
    expect(result.source).toBe("tool");
    expect(result.status_code).toBe(401);
    expect(result.message).not.toContain("ghp_abcdefghijklmnopqrstuvwxyz0123456789");
    expect(result.message).toContain("[redacted]");
    expect(result.message.length).toBeLessThanOrEqual(200);
    expect(typeof result.checked_at).toBe("string");
    expect(memory.putMemory).toHaveBeenCalledWith(
      "integration_health",
      "github",
      expect.objectContaining({ state: "invalid", status_code: 401 }),
    );
  });

  it("truncates an over-long vendor body", () => {
    const result = health.recordCredentialFailure("github", {
      source: "tool",
      statusCode: 403,
      message: "x".repeat(1000),
    });
    expect(result.message.length).toBe(200);
  });
});

describe("recordCredentialSuccess", () => {
  it("clears an invalid state to verified", () => {
    health.recordCredentialFailure("github", { source: "tool", statusCode: 401, message: "bad token" });
    const result = health.recordCredentialSuccess("github", "tool");

    expect(result.state).toBe("verified");
    expect(result.message).toBeNull();
    expect(result.status_code).toBeNull();
  });

  it("does not write when nothing was failing", () => {
    health.recordCredentialSuccess("github", "tool");
    expect(memory.putMemory).not.toHaveBeenCalled();
    expect(health.getCredentialHealth("github").state).toBe("unverified");
  });

  it("does not rewrite an already verified state", () => {
    health.recordCredentialFailure("github", { source: "probe", statusCode: 401, message: "bad token" });
    health.recordCredentialSuccess("github", "tool");
    memory.putMemory.mockClear();

    health.recordCredentialSuccess("github", "probe");
    expect(memory.putMemory).not.toHaveBeenCalled();
  });
});

describe("clearCredentialHealth", () => {
  it("resets to unverified when the credential changes or is deleted", () => {
    health.recordCredentialFailure("github", { source: "tool", statusCode: 401, message: "bad token" });

    health.clearCredentialHealth("github");

    expect(health.getCredentialHealth("github").state).toBe("unverified");
    expect(memory.deleteMemory).toHaveBeenCalledWith("integration_health", "github");
  });
});

describe("persistence", () => {
  it("reads a record written before the cache was reset", () => {
    health.recordCredentialFailure("github", { source: "probe", statusCode: 401, message: "expired" });
    health.__resetCredentialHealthForTests();

    expect(health.getCredentialHealth("github")).toMatchObject({
      state: "invalid",
      source: "probe",
      status_code: 401,
      message: "expired",
    });
  });
});
