import { promises as fs } from "node:fs";
import { join } from "node:path";
import { getDataDir } from "@/lib/db/data-dir";
import { envSchemaByName, type EnvVarDef } from "./schema";
import { envValueSchema } from "./value-schema";

const FILE_NAME = "env-overrides.json";

function overridesPath(): string {
  return join(getDataDir(), FILE_NAME);
}

export interface OverridesFile {
  readonly version: 1;
  readonly entries: Readonly<Record<string, string>>;
}

const EMPTY: OverridesFile = { version: 1, entries: {} };

function parseOverridesFile(raw: string): OverridesFile {
  const parsed = JSON.parse(raw) as Partial<OverridesFile>;
  if (!parsed || parsed.version !== 1 || !parsed.entries || typeof parsed.entries !== "object") return EMPTY;
  const known = envSchemaByName();
  const filtered: Record<string, string> = {};
  for (const [k, v] of Object.entries(parsed.entries)) {
    if (typeof v === "string" && known.has(k)) filtered[k] = v;
  }
  return { version: 1, entries: filtered };
}

function readFailure(err: unknown): OverridesFile {
  const e = err as NodeJS.ErrnoException;
  if (e.code !== "ENOENT") console.warn(`[env-overrides] failed to read ${overridesPath()}: ${e.message}`);
  return EMPTY;
}

export async function readOverrides(): Promise<OverridesFile> {
  try {
    return parseOverridesFile(await fs.readFile(overridesPath(), "utf8"));
  } catch (err) {
    return readFailure(err);
  }
}

export function readOverridesSync(): OverridesFile {
  const fsSync = require("node:fs") as typeof import("node:fs");
  try {
    return parseOverridesFile(fsSync.readFileSync(overridesPath(), "utf8"));
  } catch (err) {
    return readFailure(err);
  }
}

export async function writeOverrides(next: OverridesFile): Promise<void> {
  const path = overridesPath();
  const known = envSchemaByName();
  const filtered: Record<string, string> = {};
  for (const [k, v] of Object.entries(next.entries)) {
    if (typeof v !== "string") continue;
    if (!known.has(k)) throw new Error(`unknown env var: ${k}`);
    filtered[k] = v;
  }
  const out: OverridesFile = { version: 1, entries: filtered };
  for (const [name, value] of Object.entries(filtered)) {
    const def = known.get(name);
    if (!def) continue;
    const err = validateForSchema(def, value);
    if (err) throw new Error(`${name}: ${err}`);
  }
  await fs.mkdir(join(path, ".."), { recursive: true });
  await fs.writeFile(path, JSON.stringify(out, null, 2) + "\n", "utf8");
}

export function validateForSchema(def: EnvVarDef, value: string): string | null {
  const parsed = envValueSchema(def).safeParse(value);
  return parsed.success ? null : parsed.error.issues[0]?.message ?? "invalid value";
}

export function applyOverridesToProcessEnv(): { applied: number; skipped: number } {
  const file = readOverridesSync();
  let applied = 0;
  let skipped = 0;
  for (const [k, v] of Object.entries(file.entries)) {
    const existing = process.env[k];
    if (existing && existing.trim() !== "") {
      skipped++;
      continue;
    }
    process.env[k] = v;
    applied++;
  }
  return { applied, skipped };
}

export async function patchOverride(name: string, value: string | null): Promise<OverridesFile> {
  return patchOverrides([{ name, value }]);
}

export async function patchOverrides(
  updates: readonly { name: string; value: string | null }[],
): Promise<OverridesFile> {
  const known = envSchemaByName();
  if (updates.length === 0) throw new Error("at least one env update is required");
  for (const { name, value } of updates) {
    const def = known.get(name);
    if (!def) throw new Error(`unknown env var: ${name}`);
    if (value !== null) {
      const error = validateForSchema(def, value);
      if (error) throw new Error(`${name}: ${error}`);
    }
  }

  const current = await readOverrides();
  const next: Record<string, string> = { ...current.entries };
  for (const { name, value } of updates) {
    if (value === null) delete next[name];
    else next[name] = value;
  }
  const out: OverridesFile = { version: 1, entries: next };
  await writeOverrides(out);
  return out;
}
