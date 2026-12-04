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

  it("accepts dependabot's own title format and nothing else when the dependabot rule applies", () => {
    for (const title of [
      "build(deps): Bump the docs group in /docs with 2 updates",
      "build(deps): bump the npm group with 14 updates",
      "build(deps-dev): Bump @types/node from 24.0.0 to 24.1.0",
      "build(deps): Bump @whiskeysockets/baileys from 7.0.0-rc14 to 7.0.0",
      "ci(deps): bump the actions group with 3 updates",
    ]) {
      expect(subjectErrors(title, { dependabot: true }), title).toEqual([]);
    }
    for (const title of [
      "feat(deps): Bump x from 1 to 2",
      "build(deps): Fix the lockfile",
      "build: Bump x from 1 to 2",
      "Bump x from 1 to 2",
    ]) {
      expect(subjectErrors(title, { dependabot: true }).length, title).toBeGreaterThan(0);
    }
  });

  it("keeps the full rules for human subjects that look like dependabot titles", () => {
    expect(subjectErrors("build(deps): Bump @whiskeysockets/baileys from 7.0.0-rc14 to 7.0.0").length).toBeGreaterThan(0);
    expect(subjectErrors("build(deps): Bump the docs group").length).toBeGreaterThan(0);
  });
});
