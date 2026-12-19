import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileP = promisify(execFile);

export const GIT_PROBE_TIMEOUT_MS = 8_000;

function cleanGitEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  delete env.GIT_DIR;
  delete env.GIT_WORK_TREE;
  delete env.GIT_INDEX_FILE;
  return env;
}

async function safeGit(root: string, args: string[]): Promise<string> {
  try {
    const { stdout } = await execFileP("git", args, { cwd: root, timeout: GIT_PROBE_TIMEOUT_MS, env: cleanGitEnv() });
    return stdout.trim();
  } catch {
    return "";
  }
}

async function safeGitRaw(root: string, args: string[]): Promise<string> {
  try {
    const { stdout } = await execFileP("git", args, { cwd: root, timeout: GIT_PROBE_TIMEOUT_MS, env: cleanGitEnv() });
    return stdout.replace(/\r?\n+$/, "");
  } catch {
    return "";
  }
}

async function isGitRepo(root: string): Promise<boolean> {
  try {
    await execFileP("git", ["rev-parse", "--is-inside-work-tree"], { cwd: root, timeout: GIT_PROBE_TIMEOUT_MS, env: cleanGitEnv() });
    return true;
  } catch {
    return false;
  }
}

export interface GitProbe {
  is_repo: boolean;
  branch?: string;
  remote?: string;
  head?: string;
  dirty?: boolean;
  untracked_count?: number;
}

export interface BaseRefProbe {
  exists: boolean;
  contained: boolean;
  behind_by: number | null;
}

async function gitSucceeds(root: string, args: string[]): Promise<boolean> {
  try {
    await execFileP("git", args, { cwd: root, timeout: GIT_PROBE_TIMEOUT_MS, env: cleanGitEnv() });
    return true;
  } catch {
    return false;
  }
}

export async function probeBaseRef(root: string, ref: string): Promise<BaseRefProbe> {
  if (!ref || ref.startsWith("-") || !(await isGitRepo(root))) {
    return { exists: false, contained: false, behind_by: null };
  }
  const resolved = await safeGit(root, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]);
  if (!resolved) return { exists: false, contained: false, behind_by: null };
  const [contained, behindRaw] = await Promise.all([
    gitSucceeds(root, ["merge-base", "--is-ancestor", ref, "HEAD"]),
    safeGit(root, ["rev-list", "--count", `HEAD..${ref}`]),
  ]);
  return {
    exists: true,
    contained,
    behind_by: /^\d+$/.test(behindRaw) ? Number(behindRaw) : null,
  };
}

export async function probeGit(root: string): Promise<GitProbe> {
  if (!(await isGitRepo(root))) return { is_repo: false };

  const out: GitProbe = { is_repo: true };
  const [branch, head, remote, status] = await Promise.all([
    safeGit(root, ["rev-parse", "--abbrev-ref", "HEAD"]),
    safeGit(root, ["rev-parse", "--short", "HEAD"]),
    safeGit(root, ["config", "--get", "remote.origin.url"]),
    safeGitRaw(root, ["status", "--porcelain"]),
  ]);
  if (branch) out.branch = branch;
  if (head) out.head = head;
  if (remote) out.remote = remote;
  const lines = status ? status.split(/\r?\n/) : [];
  out.dirty = lines.length > 0;
  out.untracked_count = lines.filter((l) => l.startsWith("??")).length;
  return out;
}

export interface GitDiffSummary {
  is_repo: boolean;
  dirty: boolean;
  files_changed: number;
  insertions: number;
  deletions: number;
  status_lines: string[];
}

const EMPTY_DIFF_SUMMARY: GitDiffSummary = {
  is_repo: false, dirty: false, files_changed: 0, insertions: 0, deletions: 0, status_lines: [],
};

export async function gitDiffSummary(root: string): Promise<GitDiffSummary> {
  if (!(await isGitRepo(root))) return EMPTY_DIFF_SUMMARY;

  const [statusRaw, diffStatRaw] = await Promise.all([
    safeGitRaw(root, ["status", "--porcelain"]),
    safeGitRaw(root, ["diff", "--stat", "HEAD"]),
  ]);
  const status_lines = statusRaw ? statusRaw.split(/\r?\n/).filter(Boolean) : [];

  const summaryLine = diffStatRaw.split(/\r?\n/).filter(Boolean).pop() ?? "";
  const filesM = /(\d+) files? changed/.exec(summaryLine);
  const insM = /(\d+) insertions?\(\+\)/.exec(summaryLine);
  const delM = /(\d+) deletions?\(-\)/.exec(summaryLine);

  return {
    is_repo: true,
    dirty: status_lines.length > 0,
    files_changed: filesM ? Number(filesM[1]) : 0,
    insertions: insM ? Number(insM[1]) : 0,
    deletions: delM ? Number(delM[1]) : 0,
    status_lines,
  };
}
