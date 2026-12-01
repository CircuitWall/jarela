import { describe, expect, it } from "vitest";
import { invalidCloudIdMessage, isAtlassianCloudId } from "./atlassian-cloud-id";

describe("isAtlassianCloudId", () => {
  it.each([
    "1324a887-45db-1bf4-1e99-ef0ff456d421",
    "1324A887-45DB-1BF4-1E99-EF0FF456D421",
    "  1324a887-45db-1bf4-1e99-ef0ff456d421  ",
  ])("accepts a UUID: %j", (value) => {
    expect(isAtlassianCloudId(value)).toBe(true);
  });

  it.each([
    "",
    "   ",
    // Looks like an OAuth client ID, the usual wrong paste.
    "VA6PEVKfHrZuzI6P6qyUlVQjh3a7ABzS",
    "https://example.atlassian.net",
    "1324a887-45db-1bf4-1e99-ef0ff456d42",
    "1324a887-45db-1bf4-1e99-ef0ff456d4211",
    "1324a887_45db_1bf4_1e99_ef0ff456d421",
    "1324a887-45db-1bf4-1e99-ef0ff456d42g",
  ])("rejects a value that is not a UUID: %j", (value) => {
    expect(isAtlassianCloudId(value)).toBe(false);
  });
});

describe("invalidCloudIdMessage", () => {
  it("names the value, the expected shape, where to find it, and when to leave it empty", () => {
    const message = invalidCloudIdMessage("VA6PEVKfHrZuzI6P6qyUlVQjh3a7ABzS");
    expect(message).toContain('"VA6PEVKfHrZuzI6P6qyUlVQjh3a7ABzS"');
    expect(message).toContain("UUID");
    expect(message).toContain("/_edge/tenant_info");
    expect(message).toContain("unless you use a scoped API token");
  });

  it("shortens a very long value", () => {
    const message = invalidCloudIdMessage("x".repeat(200));
    expect(message).toContain(`${"x".repeat(40)}…`);
    expect(message).not.toContain("x".repeat(41));
  });
});
