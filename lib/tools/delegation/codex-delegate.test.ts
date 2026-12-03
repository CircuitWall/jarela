import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = mkdtempSync(join(tmpdir(), "jarela-codex-delegate-"));
process.env.JARELA_DB_DIR = root;

vi.mock("node:os", async (importOriginal) => ({
  ...await importOriginal<typeof import("node:os")>(),
  platform: () => "win32",
}));
vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return {
    ...actual,
    // Only the npm-installed Codex entrypoint is pretended to exist; every
    // other path keeps real filesystem semantics (the DB master key and
    // keyfile checks depend on accurate existsSync results).
    existsSync: (target: Parameters<typeof actual.existsSync>[0]) =>
      /codex\.js$/i.test(String(target)) || actual.existsSync(target),
  };
});

// Fake Codex CLI child for the tool-level task_name tests. Non-Codex spawns
// (the env-sync shell probe) close harmlessly so module bootstrap does not hang.
const cli = vi.hoisted(() => ({
  calls: [] as Array<{ command: string; args: string[]; cwd: string }>,
  script: [] as string[],
  exitCode: 0 as number | null,
}));

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  const { EventEmitter } = await import("node:events");
  const spawnFn = vi.fn((command: string, args: string[], opts: { cwd?: string }) => {
    const isCodex = /codex/i.test(command) || args.some((arg) => /codex/i.test(arg));
    const child = new EventEmitter() as EventEmitter & { stdout: EventEmitter; stderr: EventEmitter; kill: () => void };
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.kill = vi.fn();
    if (isCodex) cli.calls.push({ command, args, cwd: opts?.cwd ?? "" });
    queueMicrotask(() => {
      if (!isCodex) {
        child.emit("close", 0);
        return;
      }
      for (const line of cli.script) child.stdout.emit("data", Buffer.from(line + "\n"));
      child.emit("close", cli.exitCode);
    });
    return child;
  });
  return { ...actual, spawn: spawnFn };
});

vi.mock("@/lib/stores/delegate-sessions", () => ({
  getCodexSession: () => null,
  rememberCodexSession: () => {},
}));
vi.mock("../support/git-probe", () => ({ gitDiffSummary: async (cwd: string) => ({ cwd, files: [] }) }));

const { buildCodexArgs, codexDelegateTool, resolveCodexLaunch, resolveCodexWorkspace } = await import("./codex-delegate");

afterAll(() => {
  try { rmSync(root, { recursive: true, force: true }); } catch { /* ignore */ }
});
const WINDOWS_APP_DATA = process.env.APPDATA ?? "C:\\Users\\runner\\AppData\\Roaming";

describe("buildCodexArgs", () => {
  it("uses Codex JSON output and workspace-write sandbox by default", () => {
    expect(buildCodexArgs("inspect the repo", undefined, undefined, undefined)).toEqual([
      "exec", "--json", "--sandbox", "workspace-write", "inspect the repo",
    ]);
  });

  it("passes an optional model override", () => {
    expect(buildCodexArgs("fix the test", "gpt-5.6-codex", undefined, undefined)).toEqual([
      "exec", "--json", "--sandbox", "workspace-write", "--model", "gpt-5.6-codex", "fix the test",
    ]);
  });

  it("passes a trusted Codex profile and explicit extra writable directories", () => {
    expect(buildCodexArgs("work on the app", undefined, "work", ["C:\\shared"])).toEqual([
      "exec", "--json", "--sandbox", "workspace-write", "--profile", "work", "--add-dir", "C:\\shared", "work on the app",
    ]);
  });

  it("resumes a known Codex session for follow-up delegation", () => {
    expect(buildCodexArgs("continue", undefined, undefined, undefined, "thread-123")).toEqual([
      "exec", "resume", "thread-123", "--json", "continue",
    ]);
  });

  it("never puts a flag on the resume argv that codex exec resume rejects", () => {
    const args = buildCodexArgs("continue", undefined, "work", ["C:\\shared"], "thread-123");
    expect(args).toContain("--json");
    expect(args).toContain("thread-123");
    expect(args).not.toContain("--sandbox");
    expect(args).not.toContain("workspace-write");
    expect(args).not.toContain("--profile");
    expect(args).not.toContain("--add-dir");
    expect(args.at(-1)).toBe("continue");
  });

  it("keeps the supported model flag on resume", () => {
    expect(buildCodexArgs("continue", "gpt-5.6-codex", "work", ["C:\\shared"], "thread-123")).toEqual([
      "exec", "resume", "thread-123", "--json", "--model", "gpt-5.6-codex", "continue",
    ]);
  });

  it("launches npm-installed Codex through Node on Windows", () => {
    const result = resolveCodexLaunch("codex", ["login", "status"], WINDOWS_APP_DATA);
    expect(result.command).toBe(process.execPath);
    expect(result.args.at(-2)).toBe("login");
    expect(result.args.at(-1)).toBe("status");
    expect(result.args[0]).toMatch(/@openai[\\/]codex[\\/]bin[\\/]codex\.js$/);
  });

  it("launches a configured npm cmd shim through Node on Windows", () => {
    const launcher = `${WINDOWS_APP_DATA}\\npm\\codex.cmd`;
    const result = resolveCodexLaunch(launcher, ["exec", "task"], WINDOWS_APP_DATA);
    expect(result.command).toBe(process.execPath);
    expect(result.args).toEqual(expect.arrayContaining(["exec", "task"]));
    expect(result.args[0]).toMatch(/@openai[\\/]codex[\\/]bin[\\/]codex\.js$/);
  });

  it("requires an explicit or active workspace instead of using the server cwd", () => {
    expect(resolveCodexWorkspace(undefined, undefined)).toBeNull();
    expect(resolveCodexWorkspace(undefined, "C:\\work\\repo")).toBe("C:\\work\\repo");
    expect(resolveCodexWorkspace(" C:\\other\\repo ", "C:\\work\\repo")).toBe("C:\\other\\repo");
  });
});

describe("codex_delegate task_name", () => {
  beforeEach(() => {
    cli.calls = [];
    cli.exitCode = 0;
    cli.script = [
      JSON.stringify({ type: "thread.started", thread_id: "thread-1" }),
      JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "done" } }),
    ];
    delete process.env.JARELA_TOOL_SAFETY;
    delete process.env.CODEX_API_KEY;
    delete process.env.JARELA_CODEX_BIN;
    delete process.env.JARELA_CODEX_DEFAULT_MODEL;
    delete process.env.JARELA_CODEX_DEFAULT_PROFILE;
  });

  it("echoes the label and emits it first on the progress channel", async () => {
    const writer = vi.fn();
    const out = JSON.parse(await codexDelegateTool.invoke({
      task: "Fix the clamp",
      task_name: "Fix provider tool clamp",
      cwd: root,
    } as never, { writer } as never) as string);
    expect(out.task_name).toBe("Fix provider tool clamp");
    expect(writer.mock.calls[0]?.[0]).toEqual({ id: "", name: "codex_delegate", text: "▶ Fix provider tool clamp" });
    expect(cli.calls).toHaveLength(1);
  });

  it("omits the label when task_name is not supplied", async () => {
    const writer = vi.fn();
    const out = JSON.parse(await codexDelegateTool.invoke({ task: "Fix the clamp", cwd: root } as never, { writer } as never) as string);
    expect(out.task_name).toBeNull();
    const texts = writer.mock.calls.map(([arg]) => (arg as { text: string }).text);
    expect(texts.some((text) => text.startsWith("▶"))).toBe(false);
  });
});