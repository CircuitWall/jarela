import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import type { StructuredToolInterface } from "@langchain/core/tools";
import { getManifestsDir as manifestsDir, getPackagesDir as packagesDir } from "./packages-dir";
import { registerLangChainPackage, type RegisteredPackage } from "./langchain-package";
import { categorizeByVerb } from "../runtime/categorize-by-verb";
import { errorMessage } from "@/lib/utils/error";
import { isPackageDisabled } from "@/lib/stores/disabled-packages";
import { getInjectedSubprocessEnv } from "@/lib/env/allowlist";
import { BUILTIN_CATEGORIES } from "../runtime/registry";
import { DependencySpecSchema, packageRootOf, type DependencySpec } from "@/lib/dependencies/schema";

export { BUILTIN_CATEGORIES };

export const MANIFEST_SCHEMA = z.object({
  package: z.string().min(1),
  export: z.string().min(1).default("default"),
  category: z.enum(BUILTIN_CATEGORIES),
  capability: z.enum(["read", "write", "execute"]).optional(),
  args: z.record(z.string(), z.unknown()).optional(),
  requiredEnv: z.array(z.string().min(1)).optional(),
  // ADR-0121
  dependencies: z.array(DependencySpecSchema).optional(),
});

export type LangChainPackageManifest = z.infer<typeof MANIFEST_SCHEMA>;

// ADR-0121
export function manifestDependencies(manifest: LangChainPackageManifest): DependencySpec[] {
  const root = packageRootOf(manifest.package);
  return [{ kind: "node-package", id: root, scope: "managed" }, ...(manifest.dependencies ?? [])];
}

export interface LangChainPackageLoadError {
  manifest: string;
  error: string;
}

export interface LangChainPackageLoadResult {
  registered: string[];
  skipped: { manifest: string; reason: string }[];
  errors: LangChainPackageLoadError[];
}

export function getPackagesDir(): string {
  return packagesDir();
}

export function getManifestsDir(): string {
  return manifestsDir();
}

const handles: RegisteredPackage<unknown>[] = [];
let cached: LangChainPackageLoadResult | null = null;
let inflight: Promise<LangChainPackageLoadResult> | null = null;

export async function loadLangChainPackages(): Promise<LangChainPackageLoadResult> {
  if (cached) return cached;
  if (inflight) return inflight;
  inflight = doLoad().finally(() => { inflight = null; });
  cached = await inflight;
  return cached;
}

export async function reloadLangChainPackages(): Promise<LangChainPackageLoadResult> {
  for (const handle of handles.splice(0)) handle.unregister();
  cached = null;
  return loadLangChainPackages();
}

async function doLoad(): Promise<LangChainPackageLoadResult> {
  const packagesDir = getPackagesDir();
  const manifestsDir = getManifestsDir();
  const result: LangChainPackageLoadResult = { registered: [], skipped: [], errors: [] };
  if (!existsSync(manifestsDir)) return result;

  let entries: string[];
  try {
    entries = readdirSync(manifestsDir);
  } catch {
    return result;
  }

  const req = operatorRequire(packagesDir);
  dedupeSharedDeps(req);

  for (const entry of entries) {
    if (!entry.toLowerCase().endsWith(".json")) continue;
    const manifestPath = join(manifestsDir, entry);
    try {
      if (!statSync(manifestPath).isFile()) continue;
    } catch {
      continue;
    }

    const manifestName = entry.slice(0, -".json".length);
    if (isPackageDisabled(`npm:${manifestName}`)) {
      result.skipped.push({ manifest: entry, reason: "disabled by operator" });
      continue;
    }

    const loaded = await loadOneManifest(req, manifestPath);
    if ("skip" in loaded) {
      result.skipped.push({ manifest: entry, reason: loaded.skip });
      continue;
    }
    if ("error" in loaded) {
      result.errors.push({ manifest: entry, error: loaded.error });
      console.error(`[langchain-packages] ${entry}: ${loaded.error}`);
      continue;
    }
    handles.push(loaded.handle as RegisteredPackage<unknown>);
    result.registered.push(...loaded.toolNames);
  }

  return result;
}

type ManifestOutcome =
  | { error: string }
  | { skip: string }
  | { handle: RegisteredPackage<unknown>; toolNames: string[] };

class ManifestLoadError extends Error {}

function stage<T>(prefix: string, run: () => T): T {
  try {
    return run();
  } catch (err) {
    throw new ManifestLoadError(`${prefix}${errorMessage(err)}`);
  }
}

async function loadOneManifest(req: NodeJS.Require, manifestPath: string): Promise<ManifestOutcome> {
  try {
    return loadManifestOrThrow(req, manifestPath);
  } catch (err) {
    if (err instanceof ManifestLoadError) return { error: err.message };
    throw err;
  }
}

function loadManifestOrThrow(req: NodeJS.Require, manifestPath: string): ManifestOutcome {
  const raw = stage("unreadable manifest: ", () => readFileSync(manifestPath, "utf8"));
  const parsed: unknown = stage("invalid JSON: ", () => JSON.parse(raw));
  const validated = MANIFEST_SCHEMA.safeParse(parsed);
  if (!validated.success) return { error: `schema validation failed: ${validated.error.message}` };
  const manifest = validated.data;

  if (manifest.requiredEnv && manifest.requiredEnv.length > 0) {
    let injected: Record<string, string> = {};
    try {
      injected = getInjectedSubprocessEnv();
    } catch { /* keep injected empty */ }
    for (const k of manifest.requiredEnv) {
      const current = process.env[k];
      if ((!current || current.trim() === "") && injected[k]) process.env[k] = injected[k];
    }
    const missing = manifest.requiredEnv.filter((k) => !process.env[k] || process.env[k]!.trim() === "");
    if (missing.length > 0) return { skip: `required env not set: ${missing.join(", ")}` };
  }

  const resolved = stage(`cannot resolve package "${manifest.package}": `, () => req.resolve(manifest.package));
  const mod = stage("dynamic import failed: ", () => loadResolvedModule(req, resolved));
  if (manifest.export === "*") return loadWildcardManifest(manifest, mod);

  const exportName = manifest.export;
  const Ctor = mod[exportName];
  if (typeof Ctor !== "function") return { error: `export "${exportName}" is not a function/constructor` };
  const instance: unknown = stage("constructor threw: ", () =>
    new (Ctor as new (args?: Record<string, unknown>) => unknown)(manifest.args));
  if (!isStructuredTool(instance)) {
    return { error: `export "${exportName}" did not produce a StructuredTool (missing name/description/schema/invoke)` };
  }
  return registerManifestTools(manifest, [instance]);
}

function registerManifestTools(manifest: LangChainPackageManifest, instances: StructuredToolInterface[]): ManifestOutcome {
  const bucket: Record<"read" | "write" | "execute", StructuredToolInterface[]> = { read: [], write: [], execute: [] };
  for (const instance of instances) bucket[manifest.capability ?? categorizeByVerb(instance.name)].push(instance);
  try {
    const handle = registerLangChainPackage({
      category: manifest.category,
      dependencies: manifestDependencies(manifest),
      tools: {
        read: bucket.read.length ? bucket.read : undefined,
        write: bucket.write.length ? bucket.write : undefined,
        execute: bucket.execute.length ? bucket.execute : undefined,
      },
    });
    return { handle, toolNames: instances.map((instance) => instance.name) };
  } catch (err) {
    return { error: `registration failed: ${errorMessage(err)}` };
  }
}

function loadWildcardManifest(manifest: LangChainPackageManifest, mod: Record<string, unknown>): ManifestOutcome {
  const instances = new Map<string, StructuredToolInterface>();
  for (const value of Object.values(mod)) {
    if (typeof value !== "function") continue;
    let instance: unknown;
    try {
      instance = new (value as new (a?: Record<string, unknown>) => unknown)(manifest.args);
    } catch {
      try {
        instance = new (value as new () => unknown)();
      } catch {
        continue;
      }
    }
    if (isStructuredTool(instance) && !instances.has(instance.name)) instances.set(instance.name, instance);
  }

  if (instances.size === 0) {
    return { error: `wildcard import: no exports in "${manifest.package}" produced a StructuredTool` };
  }
  return registerManifestTools(manifest, [...instances.values()]);
}

export function operatorRequire(packagesDir: string): NodeJS.Require {
  const { createRequire } = (
    process as unknown as { getBuiltinModule: (id: string) => typeof import("node:module") }
  ).getBuiltinModule("node:module");
  return createRequire(join(packagesDir, "_anchor"));
}

export function isStructuredTool(v: unknown): v is StructuredToolInterface {
  if (!v || typeof v !== "object") return false;
  const o = v as Record<string, unknown>;
  return (
    typeof o.name === "string" &&
    o.name.length > 0 &&
    typeof o.description === "string" &&
    "schema" in o &&
    typeof o.invoke === "function"
  );
}

export function loadResolvedModule(req: NodeJS.Require, resolved: string): Record<string, unknown> {
  const loaded = req(resolved) as Record<string, unknown> | { default?: Record<string, unknown> };
  if (loaded && typeof loaded === "object" && "default" in loaded && loaded.default && typeof loaded.default === "object") {
    return { ...(loaded.default as Record<string, unknown>), ...loaded };
  }
  return loaded as Record<string, unknown>;
}

export function _resetLangChainPackages(): void {
  for (const handle of handles.splice(0)) handle.unregister();
  cached = null;
  inflight = null;
}

const SHARED_DEPS_TO_DEDUPE = ["@langchain/core"] as const;

function dedupeSharedDeps(operatorReq: NodeJS.Require): void {
  const cache = (operatorReq as unknown as { cache: NodeJS.Dict<NodeJS.Module> }).cache;
  for (const pkg of SHARED_DEPS_TO_DEDUPE) {
    let exportsField: Record<string, unknown> | undefined;
    try {
      exportsField = (require(`${pkg}/package.json`) as { exports?: Record<string, unknown> }).exports;
    } catch {
      continue;
    }
    if (!exportsField || typeof exportsField !== "object") continue;

    for (const subpath of Object.keys(exportsField)) {
      if (subpath === "./package.json") continue;
      const modId = subpath === "." ? pkg : `${pkg}/${subpath.slice(2)}`;
      try {
        const operatorPath = operatorReq.resolve(modId);
        const jarelaPath = require.resolve(modId);
        if (operatorPath === jarelaPath) continue;
        require(modId);
        const jarelaModule = require.cache[jarelaPath];
        if (jarelaModule) cache[operatorPath] = jarelaModule;
      } catch {
        continue;
      }
    }
  }
}
