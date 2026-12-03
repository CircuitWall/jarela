// CRUD for the `skill_repos` table (ADR-0074). A repo is a directory the
// user has asked Jarela to scan for */SKILL.md (Claude-style) and *.md
// skill files, layered over the packaged built-ins.

import { randomUUID } from "node:crypto";
import { queryAll, queryOne, runSql } from "./sql";

const now = () => new Date().toISOString();

export interface SkillRepoRow {
  id: string;
  path: string;
  label: string | null;
  writable: number;
  enabled: number;
  created_at: string;
  updated_at: string;
}

// Scan/override order: created_at ASC — a later repo's skill wins over an
// earlier repo's on id collision, so callers should apply rows in this order.
export function listSkillRepos(): SkillRepoRow[] {
  return queryAll<SkillRepoRow>("SELECT * FROM skill_repos ORDER BY created_at ASC");
}

export function listEnabledSkillRepos(): SkillRepoRow[] {
  return queryAll<SkillRepoRow>("SELECT * FROM skill_repos WHERE enabled=1 ORDER BY created_at ASC");
}

export function getSkillRepo(id: string): SkillRepoRow | null {
  return queryOne<SkillRepoRow>("SELECT * FROM skill_repos WHERE id=?", id);
}

export function getSkillRepoByPath(path: string): SkillRepoRow | null {
  return queryOne<SkillRepoRow>("SELECT * FROM skill_repos WHERE path=?", path);
}

// At most one repo may be writable at a time — write_skill/delete_skill
// target it. Undefined = "leave as-is" for updateSkillRepo; false clears it.
export function getWritableSkillRepo(): SkillRepoRow | null {
  return queryOne<SkillRepoRow>("SELECT * FROM skill_repos WHERE writable=1");
}

// The first repo added becomes writable by default so a fresh setup has
// somewhere to write to without an extra API call.
export function createSkillRepo(input: {
  path: string;
  label?: string | null;
  writable?: boolean;
}): SkillRepoRow {
  const id = randomUUID();
  const t = now();
  const makeWritable = input.writable ?? (getWritableSkillRepo() === null);
  if (makeWritable) runSql("UPDATE skill_repos SET writable=0, updated_at=? WHERE writable=1", t);
  runSql(
    `INSERT INTO skill_repos (id, path, label, writable, enabled, created_at, updated_at)
     VALUES (?, ?, ?, ?, 1, ?, ?)`,
    id, input.path, input.label ?? null, makeWritable ? 1 : 0, t, t,
  );
  return getSkillRepo(id)!;
}

export function updateSkillRepo(
  id: string,
  patch: { label?: string | null; enabled?: boolean; writable?: boolean },
): SkillRepoRow | null {
  const existing = getSkillRepo(id);
  if (!existing) return null;
  const t = now();
  if (patch.writable) runSql("UPDATE skill_repos SET writable=0, updated_at=? WHERE writable=1 AND id<>?", t, id);
  runSql(
    "UPDATE skill_repos SET label=?, enabled=?, writable=?, updated_at=? WHERE id=?",
    patch.label === undefined ? existing.label : patch.label,
    patch.enabled === undefined ? existing.enabled : patch.enabled ? 1 : 0,
    patch.writable === undefined ? existing.writable : patch.writable ? 1 : 0,
    t,
    id,
  );
  return getSkillRepo(id);
}

export function deleteSkillRepo(id: string): boolean {
  return runSql("DELETE FROM skill_repos WHERE id=?", id) > 0;
}
