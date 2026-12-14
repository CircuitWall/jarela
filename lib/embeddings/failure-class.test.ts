import { describe, expect, it } from "vitest";
import {
  CONTENT_FAILURE_MESSAGES,
  UNRECOGNIZED_FAILURE_RETRY_AFTER_MS,
  isContentFailureMessage,
  isInfrastructureError,
  isTerminalEmbedFailure,
} from "./failure-class";

function nodeError(name: string, code: string, message: string): Error {
  return Object.assign(new Error(message), { name, code });
}

describe("embedding failure classification", () => {
  it("recognizes exactly the content messages the local worker reports", () => {
    for (const message of CONTENT_FAILURE_MESSAGES) expect(isContentFailureMessage(message)).toBe(true);
    expect(isContentFailureMessage("local inference worker timed out after 5 minutes")).toBe(false);
    expect(isContentFailureMessage(null)).toBe(false);
  });

  it("keeps the content messages in step with the worker source", async () => {
    const { readFileSync } = await import("node:fs");
    const { join } = await import("node:path");
    const worker = readFileSync(join(__dirname, "local-inference-worker.mjs"), "utf8");
    for (const message of CONTENT_FAILURE_MESSAGES) expect(worker).toContain(message);
  });

  it("treats programming errors and Node ERR_ codes as infrastructure", () => {
    const invalidArg = nodeError(
      "TypeError", "ERR_INVALID_ARG_TYPE",
      'The "path" argument must be of type string or an instance of URL. Received an instance of URL',
    );
    expect(isInfrastructureError(invalidArg)).toBe(true);
    expect(isInfrastructureError(new RangeError("out of range"))).toBe(true);
    expect(isInfrastructureError(nodeError("Error", "ERR_WORKER_OUT_OF_MEMORY", "oom"))).toBe(true);
    expect(isInfrastructureError(new Error("HTTP 400 Bad Request"))).toBe(false);
    expect(isInfrastructureError("a string")).toBe(false);
    expect(isInfrastructureError(null)).toBe(false);
  });

  it("never marks a transient failure terminal", () => {
    expect(isTerminalEmbedFailure(new Error("HTTP 429"), { transient: true, local: false })).toBe(false);
    expect(isTerminalEmbedFailure(new Error("cannot embed empty text with the local model"), { transient: true, local: true })).toBe(false);
  });

  it("marks a provider 4xx terminal but not a programming error from the provider path", () => {
    expect(isTerminalEmbedFailure(new Error("HTTP 401 Unauthorized"), { transient: false, local: false })).toBe(true);
    expect(isTerminalEmbedFailure(new TypeError("x is not a function"), { transient: false, local: false })).toBe(false);
  });

  it("marks only content failures from the local model terminal", () => {
    for (const message of CONTENT_FAILURE_MESSAGES) {
      expect(isTerminalEmbedFailure(new Error(message), { transient: false, local: true })).toBe(true);
    }
    for (const message of [
      "local embedding returned 3/4 vectors",
      "local embedding returned 128 dimensions; expected 384",
      "local inference worker failed: exited (code 1)",
      "something unexpected",
    ]) {
      expect(isTerminalEmbedFailure(new Error(message), { transient: false, local: true })).toBe(false);
    }
    expect(isTerminalEmbedFailure(
      nodeError("TypeError", "ERR_INVALID_ARG_TYPE", "path must be a string"), { transient: false, local: true },
    )).toBe(false);
  });

  it("waits a week before retrying an unrecognized terminal failure", () => {
    expect(UNRECOGNIZED_FAILURE_RETRY_AFTER_MS).toBe(7 * 24 * 60 * 60 * 1000);
  });
});
