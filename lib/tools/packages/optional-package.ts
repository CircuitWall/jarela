import { join } from "node:path";
import { getPackagesDir } from "./packages-dir";

const missing = Symbol("optional-package-missing");
const testOverrides = new Map<string, AnyModule>();

type AnyModule = Record<string, unknown>;

type OptionalRequire = NodeJS.Require;

function createRuntimeRequire(anchor: string): OptionalRequire {
  const getBuiltinModule = (process as unknown as {
    getBuiltinModule?: (id: string) => typeof import("node:module") | undefined;
  }).getBuiltinModule;
  if (!getBuiltinModule) throw new Error("Node runtime does not expose getBuiltinModule");
  const moduleBuiltin = getBuiltinModule("node:module");
  if (!moduleBuiltin) throw new Error("Node runtime cannot load node:module");
  return moduleBuiltin.createRequire(anchor);
}

function managedPackagePath(packageName: string): string {
  return join(getPackagesDir(), "node_modules", packageName);
}

interface ResolvedOptionalPackage {
  req: OptionalRequire;
  path: string;
}

interface ResolveOptions {
  appRootFallback?: boolean;
}

type CachedOptionalPackage =
  | { status: "loaded"; module: AnyModule; resolved: ResolvedOptionalPackage }
  | { status: "missing" }
  | { status: "failed"; resolved: ResolvedOptionalPackage };

const loadCache = new Map<string, CachedOptionalPackage>();

function optionalPackageCacheKey(packageName: string, options: ResolveOptions): string {
  return JSON.stringify([
    packageName,
    getPackagesDir(),
    options.appRootFallback === true,
    // A non-empty JARELA_PACKAGES_DIR blocks the workspace fallback even when
    // it resolves to the same directory as the default data-dir packages path.
    Boolean(process.env.JARELA_PACKAGES_DIR?.trim()),
    process.cwd(),
  ]);
}

function resolveOptionalPackage(packageName: string, options: ResolveOptions = {}): ResolvedOptionalPackage | null {
  const managedReq = createRuntimeRequire(join(getPackagesDir(), "_anchor"));
  try {
    return { req: managedReq, path: managedReq.resolve(managedPackagePath(packageName)) };
  } catch {
    // Workspace builds expose bundled @circuitwall packages from the app root.
  }

  const eligible = packageName.startsWith("@circuitwall/") || options.appRootFallback === true;
  if (!eligible) return null;
  if (process.env.JARELA_PACKAGES_DIR?.trim()) return null;

  const appReq = createRuntimeRequire(join(process.cwd(), "package.json"));
  try {
    return { req: appReq, path: appReq.resolve(packageName) };
  } catch {
    return null;
  }
}

function getOrLoadOptionalPackage(packageName: string, options: ResolveOptions): CachedOptionalPackage {
  const key = optionalPackageCacheKey(packageName, options);
  const cached = loadCache.get(key);
  if (cached) return cached;

  const resolved = resolveOptionalPackage(packageName, options);
  if (!resolved) {
    const entry: CachedOptionalPackage = { status: "missing" };
    loadCache.set(key, entry);
    return entry;
  }

  try {
    const loadedModule = resolved.req(resolved.path) as AnyModule;
    const entry: CachedOptionalPackage = { status: "loaded", module: loadedModule, resolved };
    loadCache.set(key, entry);
    return entry;
  } catch (err) {
    console.error(`[optional-package] failed to load ${packageName}: ${err instanceof Error ? err.message : String(err)}`);
    const entry: CachedOptionalPackage = { status: "failed", resolved };
    loadCache.set(key, entry);
    return entry;
  }
}

export function loadOptionalPackage<T extends AnyModule>(packageName: string, options: ResolveOptions = {}): T | null {
  const override = testOverrides.get(packageName);
  if (override) return override as T;
  const entry = getOrLoadOptionalPackage(packageName, options);
  return entry.status === "loaded" ? (entry.module as T) : null;
}

export function optionalExport<T>(packageName: string, exportName: string, fallback: T): T {
  const mod = loadOptionalPackage<AnyModule>(packageName);
  const value = mod?.[exportName];
  return (value === undefined ? fallback : value) as T;
}

export function optionalTools<T>(packageName: string, exportName: string): readonly T[] {
  return new Proxy([] as T[], {
    get(_target, property) {
      const values = optionalExport<readonly T[]>(packageName, exportName, []);
      const value = Reflect.get(values, property, values);
      return typeof value === "function" ? value.bind(values) : value;
    },
  });
}

export function optionalFunction<T extends (...args: any[]) => any>(
  packageName: string,
  exportName: string,
  fallback: T,
): T {
  return ((...args: Parameters<T>) => {
    const fn = optionalExport<T | typeof missing>(packageName, exportName, missing);
    return fn === missing ? fallback(...args) : fn(...args);
  }) as T;
}

export function isOptionalPackageInstalled(packageName: string, options: ResolveOptions = {}): boolean {
  const override = testOverrides.get(packageName);
  if (override) return true;
  return getOrLoadOptionalPackage(packageName, options).status === "loaded";
}

export function clearOptionalPackageCache(): void {
  const resolvedEntries: ResolvedOptionalPackage[] = [];
  for (const entry of loadCache.values()) {
    if (entry.status === "missing") continue;
    resolvedEntries.push(entry.resolved);
  }
  loadCache.clear();
  for (const { req, path } of resolvedEntries) {
    // Remove only the resolved package entry so a reload re-executes it while
    // its transitive dependencies stay cached.
    delete req.cache[path];
  }
}

export function _setOptionalPackageForTests(packageName: string, module: AnyModule): void {
  testOverrides.set(packageName, module);
}

export function _clearOptionalPackageTestOverrides(): void {
  testOverrides.clear();
  clearOptionalPackageCache();
}
