import { accessSync, constants, statSync } from "node:fs";
import { join } from "node:path";

const DEFAULT_PATHEXT = ".COM;.EXE;.BAT;.CMD";
const TTL_MS = 30_000;

interface CacheEntry {
  path: string | null;
  checkedAt: number;
}

const cache = new Map<string, CacheEntry>();

export interface ExecutableLookupOptions {
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  force?: boolean;
}

function extensionsFor(platform: NodeJS.Platform, env: NodeJS.ProcessEnv): string[] {
  if (platform !== "win32") return [""];
  const raw = env.PATHEXT?.trim() || DEFAULT_PATHEXT;
  return ["", ...raw.split(";").map((e) => e.trim()).filter(Boolean)];
}

function isAbsoluteFor(file: string, platform: NodeJS.Platform): boolean {
  if (platform === "win32") return /^[A-Za-z]:[\\/]/.test(file) || file.startsWith("\\\\");
  return file.startsWith("/");
}

function isExecutableFile(file: string, platform: NodeJS.Platform, env: NodeJS.ProcessEnv): boolean {
  try {
    if (!statSync(file).isFile()) return false;
  } catch {
    return false;
  }
  if (platform === "win32") {
    const ext = /(\.[^.\\/]+)$/.exec(file)?.[1]?.toUpperCase();
    if (!ext) return false;
    return extensionsFor("win32", env).some((e) => e !== "" && e.toUpperCase() === ext);
  }
  try {
    accessSync(file, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function lookup(name: string, platform: NodeJS.Platform, env: NodeJS.ProcessEnv): string | null {
  const exts = extensionsFor(platform, env);

  if (isAbsoluteFor(name, platform) || name.includes("/") || name.includes("\\")) {
    for (const ext of exts) {
      const candidate = `${name}${ext}`;
      if (isExecutableFile(candidate, platform, env)) return candidate;
    }
    return null;
  }

  const pathVar = env.PATH ?? env.Path ?? "";
  if (pathVar.trim() === "") return null;
  for (const dir of pathVar.split(platform === "win32" ? ";" : ":")) {
    if (dir.trim() === "") continue;
    for (const ext of exts) {
      const candidate = join(dir, `${name}${ext}`);
      if (isExecutableFile(candidate, platform, env)) return candidate;
    }
  }
  return null;
}

export function findExecutable(name: string, options: ExecutableLookupOptions = {}): string | null {
  const trimmed = name.trim();
  if (trimmed === "") return null;
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const key = `${platform}|${trimmed}|${env.PATH ?? env.Path ?? ""}|${env.PATHEXT ?? ""}`;

  if (!options.force) {
    const hit = cache.get(key);
    if (hit && Date.now() - hit.checkedAt <= TTL_MS) return hit.path;
  }

  const path = lookup(trimmed, platform, env);
  cache.set(key, { path, checkedAt: Date.now() });
  return path;
}

export function isExecutableOnPath(name: string, options: ExecutableLookupOptions = {}): boolean {
  return findExecutable(name, options) !== null;
}

export function resetExecutableCache(): void {
  cache.clear();
}
