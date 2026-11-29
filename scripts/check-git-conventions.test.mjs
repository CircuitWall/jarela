import { describe, expect, it } from "vitest";
import { isDependabot, subjectErrors } from "./check-git-conventions.mjs";

const longDependabotTitle =
  "build(deps): bump markdown from 3.11.3 to 3.11.4 in /docs in the docs group";

describe("git conventions", () => {
  it("caps human-authored subjects at 72 characters", () => {
    expect(longDependabotTitle.length).toBeGreaterThan(72);
    expect(subjectErrors(longDependabotTitle)).toContainEqual(
      expect.stringContaining("72 characters or less"),
    );
  });

  it("allows long dependabot subjects without weakening the format rules", () => {
    expect(subjectErrors(longDependabotTitle, { allowLong: true })).toEqual([]);
    expect(subjectErrors("build(deps): Bump markdown", { allowLong: true }).length).toBeGreaterThan(0);
    expect(subjectErrors("build-deps: bump markdown", { allowLong: true }).length).toBeGreaterThan(0);
  });

  it("recognizes dependabot authors from names and emails", () => {
    expect(isDependabot("dependabot[bot]")).toBe(true);
    expect(isDependabot("49699333+dependabot[bot]@users.noreply.github.com")).toBe(true);
    expect(isDependabot("alice")).toBe(false);
  });
});
