import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  _clearOptionalPackageTestOverrides,
  _setOptionalPackageForTests,
  clearOptionalPackageCache,
  isOptionalPackageInstalled,
  loadOptionalPackage,
  optionalFunction,
  optionalTools,
} from "./optional-package";

describe("optional package resolution", () => {
  let managedDir: string;
  let originalPackagesDir: string | undefined;

  beforeEach(() => {
    originalPackagesDir = process.env.JARELA_PACKAGES_DIR;
    managedDir = mkdtempSync(join(tmpdir(), "jarela-optional-packages-"));
    process.env.JARELA_PACKAGES_DIR = managedDir;
  });

  afterEach(() => {
    if (originalPackagesDir === undefined) delete process.env.JARELA_PACKAGES_DIR;
    else process.env.JARELA_PACKAGES_DIR = originalPackagesDir;
    rmSync(managedDir, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  function writeManagedPackage(packageName: string, entry: string): string {
    const packageDir = join(managedDir, "node_modules", packageName);
    mkdirSync(packageDir, { recursive: true });
    writeFileSync(join(packageDir, "package.json"), JSON.stringify({
      name: packageName,
      version: "1.0.0",
      main: "index.cjs",
    }));
    writeFileSync(join(packageDir, "index.cjs"), entry);
    return packageDir;
  }

  it("prefers a package installed in the managed packages directory", () => {
    const packageDir = join(managedDir, "node_modules", "fake-optional-package");
    mkdirSync(packageDir, { recursive: true });
    writeFileSync(join(packageDir, "package.json"), JSON.stringify({
      name: "fake-optional-package",
      version: "1.0.0",
      main: "index.cjs",
    }));
    writeFileSync(join(packageDir, "index.cjs"), 'module.exports = { source: "managed" };');

    expect(loadOptionalPackage("fake-optional-package")).toEqual({ source: "managed" });
  });

  it.each([
    "@circuitwall/atlassian-langchain",
    "@circuitwall/github-langchain",
    "@circuitwall/icloud-langchain",
    "@circuitwall/jira-align-langchain",
    "@circuitwall/ms-todo-langchain",
  ])("falls back to the app workspace for %s", (packageName) => {
    delete process.env.JARELA_PACKAGES_DIR;
    expect(loadOptionalPackage(packageName)).not.toBeNull();
    expect(isOptionalPackageInstalled(packageName)).toBe(true);
  });

  it("exposes exports from the workspace fallback", () => {
    delete process.env.JARELA_PACKAGES_DIR;
    const loaded = loadOptionalPackage<{ githubFetch?: unknown }>("@circuitwall/github-langchain");

    expect(loaded).not.toBeNull();
    expect(typeof loaded?.githubFetch).toBe("function");
  });

  it("treats an absent optional package as a normal miss", () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});

    expect(loadOptionalPackage("@circuitwall/not-installed")).toBeNull();
    expect(error).not.toHaveBeenCalled();
  });

  it("does not treat unrelated app dependencies as installed optional packages", () => {
    expect(loadOptionalPackage("@langchain/core")).toBeNull();
  });

  it("honors an explicit managed directory even when a workspace package exists", () => {
    expect(loadOptionalPackage("@circuitwall/github-langchain")).toBeNull();
    expect(isOptionalPackageInstalled("@circuitwall/github-langchain")).toBe(false);
  });

  it("logs a load failure once per cache entry across repeated lookups", () => {
    writeManagedPackage("fake-broken-package", 'throw new Error("boom");');
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const tools = optionalTools<{ name: string }>("fake-broken-package", "fakeTools");
    const fn = optionalFunction("fake-broken-package", "fakeFn", () => "fallback");

    expect(loadOptionalPackage("fake-broken-package")).toBeNull();
    expect(loadOptionalPackage("fake-broken-package")).toBeNull();
    expect(isOptionalPackageInstalled("fake-broken-package")).toBe(false);
    expect(isOptionalPackageInstalled("fake-broken-package")).toBe(false);
    expect(tools.length).toBe(0);
    expect(tools.length).toBe(0);
    expect(fn()).toBe("fallback");
    expect(fn()).toBe("fallback");

    expect(error).toHaveBeenCalledTimes(1);
    expect(String(error.mock.calls[0]?.[0])).toContain(
      "[optional-package] failed to load fake-broken-package",
    );

    clearOptionalPackageCache();
    expect(loadOptionalPackage("fake-broken-package")).toBeNull();
    expect(error).toHaveBeenCalledTimes(2);
    expect(loadOptionalPackage("fake-broken-package")).toBeNull();
    expect(error).toHaveBeenCalledTimes(2);
    clearOptionalPackageCache();
  });

  it("caches a missing package until the cache is cleared", () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});

    expect(loadOptionalPackage("fake-late-package")).toBeNull();
    expect(isOptionalPackageInstalled("fake-late-package")).toBe(false);

    writeManagedPackage("fake-late-package", 'module.exports = { source: "late" };');

    expect(loadOptionalPackage("fake-late-package")).toBeNull();
    expect(isOptionalPackageInstalled("fake-late-package")).toBe(false);

    clearOptionalPackageCache();
    expect(isOptionalPackageInstalled("fake-late-package")).toBe(true);
    expect(loadOptionalPackage("fake-late-package")).toEqual({ source: "late" });
    expect(error).not.toHaveBeenCalled();
    clearOptionalPackageCache();
  });

  it("returns the cached module and re-executes the entry after clearing the cache", () => {
    const globalState = globalThis as { __jarelaOptionalPackageDepLoads?: number };
    delete globalState.__jarelaOptionalPackageDepLoads;
    const packageDir = writeManagedPackage("fake-reloadable-package", [
      'const dep = require("./dep.cjs");',
      'module.exports = { source: "v1", depLoads: dep.loads };',
    ].join("\n"));
    writeFileSync(join(packageDir, "dep.cjs"), [
      "globalThis.__jarelaOptionalPackageDepLoads = (globalThis.__jarelaOptionalPackageDepLoads ?? 0) + 1;",
      "module.exports = { loads: globalThis.__jarelaOptionalPackageDepLoads };",
    ].join("\n"));

    try {
      const first = loadOptionalPackage<{ source: string; depLoads: number }>("fake-reloadable-package");
      expect(first).toEqual({ source: "v1", depLoads: 1 });
      expect(loadOptionalPackage("fake-reloadable-package")).toBe(first);

      writeFileSync(join(packageDir, "index.cjs"), [
        'const dep = require("./dep.cjs");',
        'module.exports = { source: "v2", depLoads: dep.loads };',
      ].join("\n"));

      expect(loadOptionalPackage("fake-reloadable-package")).toBe(first);

      clearOptionalPackageCache();
      const reloaded = loadOptionalPackage<{ source: string; depLoads: number }>("fake-reloadable-package");
      expect(reloaded).toEqual({ source: "v2", depLoads: 1 });
      expect(reloaded).not.toBe(first);
      clearOptionalPackageCache();
    } finally {
      delete globalState.__jarelaOptionalPackageDepLoads;
    }
  });

  it("keeps test overrides ahead of cached results", () => {
    _setOptionalPackageForTests("fake-override-package", { source: "override" });
    try {
      expect(loadOptionalPackage("fake-override-package")).toEqual({ source: "override" });
      expect(isOptionalPackageInstalled("fake-override-package")).toBe(true);

      clearOptionalPackageCache();
      expect(loadOptionalPackage("fake-override-package")).toEqual({ source: "override" });
    } finally {
      _clearOptionalPackageTestOverrides();
    }
  });
});