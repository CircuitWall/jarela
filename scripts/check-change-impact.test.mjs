import { afterEach, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { changedFiles, evaluate, parseArgs } from "./check-change-impact.mjs";

const roots = [];

function makeRepo() {
  const root = mkdtempSync(join(tmpdir(), "jarela-change-impact-"));
  roots.push(root);
  const run = (...args) =>
    execFileSync("git", args, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  run("-c", "init.defaultBranch=main", "init", "--quiet");
  run("config", "user.email", "agent@example.invalid");
  run("config", "user.name", "Agent Fixture");
  run("config", "commit.gpgsign", "false");
  writeFileSync(join(root, "tracked.ts"), "export const value = 1;\n");
  writeFileSync(join(root, "deleted.ts"), "export const gone = true;\n");
  run("add", ".");
  run("commit", "--quiet", "-m", "fixture");
  writeFileSync(join(root, "tracked.ts"), "export const value = 2;\n");
  rmSync(join(root, "deleted.ts"));
  writeFileSync(join(root, "untracked.ts"), "export const added = true;\n");
  return root;
}

afterEach(() => {
  while (roots.length > 0) rmSync(roots.pop(), { recursive: true, force: true });
});

describe("parseArgs", () => {
  it("signals --help without exiting", () => {
    expect(parseArgs(["--help"])).toMatchObject({ help: true });
    expect(parseArgs(["-h"])).toMatchObject({ help: true });
  });

  it("accepts --worktree without resolving a base ref", () => {
    expect(parseArgs(["--worktree"])).toMatchObject({
      worktree: true,
      staged: false,
      base: "",
      head: "HEAD",
    });
  });

  it("rejects --worktree with --staged", () => {
    expect(() => parseArgs(["--worktree", "--staged"])).toThrow(
      "--worktree cannot be combined with --staged",
    );
  });

  it("rejects --worktree with --base", () => {
    expect(() => parseArgs(["--worktree", "--base", "origin/main"])).toThrow(
      "--worktree cannot be combined with --base/--head",
    );
  });

  it("rejects --worktree with --head", () => {
    expect(() => parseArgs(["--worktree", "--head", "HEAD~1"])).toThrow(
      "--worktree cannot be combined with --base/--head",
    );
  });
});

describe("worktree file collection", () => {
  it("includes tracked and untracked changes but excludes deletions", () => {
    const root = makeRepo();
    expect(changedFiles({ worktree: true, cwd: root })).toEqual(["tracked.ts", "untracked.ts"]);
  });
});

describe("evaluate", () => {
  it("maps tool source to the tool-surface rule", () => {
    const findings = evaluate(["lib/tools/general/example.ts"]);
    expect(findings.map((finding) => finding.id)).toEqual(["tool-surface"]);
    expect(findings[0].files).toEqual(["lib/tools/general/example.ts"]);
  });

  it("maps ADR documents to architecture-decisions", () => {
    const findings = evaluate(["docs/adr/0001-example.md"]);
    expect(findings.map((finding) => finding.id)).toEqual(["architecture-decisions"]);
    expect(findings[0].files).toEqual(["docs/adr/0001-example.md"]);
  });

  it("returns no findings for an unrelated document", () => {
    expect(evaluate(["docs/index.md"])).toEqual([]);
  });
});
