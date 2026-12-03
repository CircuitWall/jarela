/**
 * Shared CommonJS plugin loader for drop-in `.cjs` files, used by
 * `lib/providers/external.ts` (`ModelProvider`) and
 * `lib/tools/runtime/external.ts` (`ExternalToolDef`). It resolves
 * `createRequire` via `process.getBuiltinModule` so webpack/Next can't
 * tree-shake it, anchors the require at `<dir>/_anchor` so the operator's
 * local `node_modules/` wins over Jarela's bundled deps, cache-busts per scan
 * so saved edits show up without a restart, and rejects invalid shapes,
 * duplicates, and built-in name collisions. The predicate, name extractor,
 * and kind label are parameterized.
 */
import { join } from "node:path";
import { existsSync, readdirSync, statSync } from "node:fs";
import { errorMessage } from "@/lib/utils/error";

export interface PluginLoadError {
  file: string;
  error: string;
}

export interface PluginScanOptions<T> {
  /** Absolute directory to scan. May not exist yet — that yields zero results. */
  dir: string;
  /** Names that already belong to built-in objects of the same kind. */
  builtins: ReadonlySet<string>;
  /**
   * Validate a loaded module. Return the validated object on success,
   * or `null` to skip with a generic "invalid shape" error. Throw to
   * surface a custom error message via `error.message`.
   */
  validate: (mod: unknown) => T | null;
  /** Extract the unique name of a validated object. */
  getName: (def: T) => string;
  /** Human-readable kind for the generic invalid-shape error message. */
  kindLabel: string;
  /** Console-prefix scope, e.g. `"providers"` / `"tools"`. */
  logScope: string;
}

export interface PluginScanResult<T> {
  defs: Array<{ def: T; file: string }>;
  errors: PluginLoadError[];
}

/** Scan `dir` for plugin files; returns valid defs plus per-file errors. Safe to call per request. */
export function scanCjsPlugins<T>(opts: PluginScanOptions<T>): PluginScanResult<T> {
  const { dir, builtins, validate, getName, kindLabel, logScope } = opts;
  const defs: Array<{ def: T; file: string }> = [];
  const errors: PluginLoadError[] = [];
  if (!existsSync(dir)) return { defs, errors };

  // Anchor to a real on-disk path: import.meta.url is a virtual chunk URL.
  const { createRequire } = (
    process as unknown as { getBuiltinModule: (id: string) => typeof import("node:module") }
  ).getBuiltinModule("node:module");
  const req = createRequire(join(dir, "_anchor"));

  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return { defs, errors };
  }

  const seen = new Set<string>();
  // Record a per-file error and log it at `level`; `logLine` is the console text.
  const reject = (entry: string, error: string, level: "error" | "warn", ...logLine: unknown[]): void => {
    errors.push({ file: entry, error });
    console[level](...logLine);
  };

  for (const entry of entries) {
    if (!/\.(c?js|ts)$/i.test(entry)) continue;
    const path = join(dir, entry);
    try {
      if (!statSync(path).isFile()) continue;
    } catch {
      continue;
    }

    let mod: unknown;
    try {
      delete req.cache[req.resolve(path)];
      mod = req(path);
    } catch (err) {
      reject(entry, errorMessage(err), "error", `[${logScope}] failed to load ${entry}:`, err);
      continue;
    }

    const candidate = (mod as { default?: unknown })?.default ?? (mod as unknown);
    let def: T | null;
    try {
      def = validate(candidate);
    } catch (err) {
      const msg = errorMessage(err);
      reject(entry, msg, "error", `[${logScope}] ${entry}: ${msg}`);
      continue;
    }
    if (def === null) {
      const msg = `does not export a valid ${kindLabel}`;
      reject(entry, msg, "error", `[${logScope}] ${entry} ${msg}`);
      continue;
    }

    const name = getName(def);
    const kind = logScope.replace(/s$/, "");
    if (builtins.has(name)) {
      const msg = `name "${name}" collides with a built-in ${kind} — built-in takes precedence`;
      reject(entry, msg, "warn", `[${logScope}] external ${entry}: ${msg}`);
      continue;
    }
    if (seen.has(name)) {
      const msg = `duplicate external ${kind} "${name}"`;
      reject(entry, msg, "warn", `[${logScope}] ${entry}: ${msg}`);
      continue;
    }
    seen.add(name);
    defs.push({ def, file: entry });
  }

  return { defs, errors };
}
