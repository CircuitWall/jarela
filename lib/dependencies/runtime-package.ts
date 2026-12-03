// ADR-0122
import { join } from "node:path";

import { getPackagesDir } from "@/lib/tools/packages/packages-dir";

export class RuntimePackageUnavailableError extends Error {
  readonly packageName: string;

  constructor(packageName: string, capability: string) {
    super(
      `${capability} needs the "${packageName}" package, which is not installed. ` +
      `Install it from Settings → Tools → Packages (or run "npm install --save ${packageName}" in the Jarela packages directory).`,
    );
    this.name = "RuntimePackageUnavailableError";
    this.packageName = packageName;
  }
}

type AnyModule = Record<string, unknown>;

const testOverrides = new Map<string, AnyModule>();

function runtimeRequire(anchor: string): NodeJS.Require {
  const getBuiltinModule = (process as unknown as {
    getBuiltinModule?: (id: string) => typeof import("node:module") | undefined;
  }).getBuiltinModule;
  if (!getBuiltinModule) throw new Error("Node runtime does not expose getBuiltinModule");
  const moduleBuiltin = getBuiltinModule("node:module");
  if (!moduleBuiltin) throw new Error("Node runtime cannot load node:module");
  return moduleBuiltin.createRequire(anchor);
}

export function loadRuntimePackage<T extends AnyModule>(packageName: string): T | null {
  const override = testOverrides.get(packageName);
  if (override) return override as T;

  try {
    const managed = runtimeRequire(join(getPackagesDir(), "_anchor"));
    return managed(managed.resolve(join(getPackagesDir(), "node_modules", packageName))) as T;
  } catch {
    // Fall through to the app root.
  }

  if (process.env.JARELA_PACKAGES_DIR?.trim()) return null;

  try {
    const app = runtimeRequire(join(process.cwd(), "package.json"));
    return app(app.resolve(packageName)) as T;
  } catch {
    return null;
  }
}

export function requireRuntimePackage<T extends AnyModule>(packageName: string, capability: string): T {
  const loaded = loadRuntimePackage<T>(packageName);
  if (!loaded) throw new RuntimePackageUnavailableError(packageName, capability);
  return loaded;
}

export function isRuntimePackageInstalled(packageName: string): boolean {
  return loadRuntimePackage(packageName) !== null;
}

export function _setRuntimePackageForTests(packageName: string, module: AnyModule): void {
  testOverrides.set(packageName, module);
}

export function _clearRuntimePackageTestOverrides(): void {
  testOverrides.clear();
}
