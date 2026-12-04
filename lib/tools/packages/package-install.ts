import { spawn } from "cross-spawn";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import {
  getPackagesDir,
  isStructuredTool,
  loadResolvedModule,
  operatorRequire,
  reloadLangChainPackages,
} from "./langchain-packages";
import { reloadDefaultPackages } from "./default-packages";
import { isPackageAllowed, type PackageAllowDecision } from "./package-allowlist";
import {
  classifyInstallFailure,
  probePackageExists,
  suggestPackageName,
  type InstallFailureCode,
} from "./package-registry";
import { findOptionalPackage } from "@/lib/dependencies/optional-catalog";
import { errorMessage } from "@/lib/utils/error";

export interface IntrospectedTool {
  export: string;
  name: string;
  description: string;
  requiredEnv: string[];
}

export interface PackageInstallResult {
  spec: string;
  publisher: string;
  resolvedPackage: string;
  installedVersion: string | null;
  tools: IntrospectedTool[];
}

export interface PendingInstall {
  id: string;
  spec: string;
  version: string | null;
  publisher: string;
  reason: string;
  createdAt: string;
}

export type InstallOutcome =
  | { status: "installed"; result: PackageInstallResult }
  | { status: "pending"; pending: PendingInstall; allowDecision: PackageAllowDecision };

export class PackageInstallError extends Error {
  readonly code: InstallFailureCode;
  readonly spec: string;
  readonly suggestion: string | null;

  constructor(code: InstallFailureCode, spec: string, detail = "",
               suggestion: string | null = suggestPackageName(spec)) {
    super(describeInstallFailure(code, spec, detail, suggestion));
    this.name = "PackageInstallError";
    this.code = code;
    this.spec = spec;
    this.suggestion = suggestion;
  }
}

function describeInstallFailure(code: InstallFailureCode, spec: string, detail: string, suggestion: string | null): string {
  const oneClick = suggestion && findOptionalPackage(suggestion)
    ? ` "${suggestion}" is optional and installs in one click from Settings → Tools → Packages → Optional packages.`
    : "";
  switch (code) {
    case "not_found":
      return `Package "${spec}" was not found on the npm registry.` +
        (suggestion ? ` Did you mean "${suggestion}"?` : "") + oneClick;
    case "forbidden":
      return `The registry denied access to "${spec}" (401/403). Check the credentials in your .npmrc.`;
    case "peer_conflict":
      return `"${spec}" has an unresolvable peer dependency with the packages already installed.`;
    case "network":
      return `Could not reach the npm registry while installing "${spec}". Check your connection or proxy, then retry.`;
    default:
      return `Installing "${spec}" failed${detail ? `: ${detail.slice(0, 300)}` : ""}`;
  }
}

async function assertPackageExists(spec: string): Promise<void> {
  if (await probePackageExists(spec) !== "missing") return;
  throw new PackageInstallError("not_found", spec);
}

function toInstallError(err: unknown, spec: string): PackageInstallError {
  if (err instanceof PackageInstallError) return err;
  const message = errorMessage(err);
  return new PackageInstallError(classifyInstallFailure(message), spec, message);
}

function pendingDir(): string {
  return join(getPackagesDir(), "pending");
}

function readJsonFile<T>(path: string): T | null {
  if (!existsSync(path)) return null;
  try {
    return JSON.parse(readFileSync(path, "utf8")) as T;
  } catch {
    return null;
  }
}

function ensureDir(dir: string): void {
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
}

function ensurePackagesPackageJson(packagesDir: string): void {
  ensureDir(packagesDir);
  const pkgPath = join(packagesDir, "package.json");
  if (existsSync(pkgPath)) return;
  const pkg = {
    name: "jarela-installed-packages",
    private: true,
    description: "Auto-managed by Jarela for hot-loaded LangChain tool packages.",
  };
  writeFileSync(pkgPath, JSON.stringify(pkg, null, 2));
}

export async function beginInstall(input: { spec: string; version?: string }): Promise<InstallOutcome> {
  const spec = input.spec.trim();
  if (!spec) throw new Error("spec is required");
  await assertPackageExists(spec);

  const decision = isPackageAllowed(spec);
  if (!decision.allowed) {
    return { status: "pending", pending: writePending(spec, input.version ?? null, decision), allowDecision: decision };
  }
  return { status: "installed", result: await runInstall(spec, input.version ?? null) };
}

export async function approvePackageInstall(id: string): Promise<PackageInstallResult> {
  const pending = readPending(id);
  if (!pending) throw new Error(`unknown approval id: ${id}`);
  try {
    await assertPackageExists(pending.spec);
    const result = await runInstall(pending.spec, pending.version);
    deletePending(id);
    return result;
  } catch (err) {
    const failure = toInstallError(err, pending.spec);
    if (failure.code === "not_found") deletePending(id);
    throw failure;
  }
}

export async function removePackage(spec: string): Promise<void> {
  const packageName = stripVersion(spec.trim());
  if (!packageName) throw new Error("spec is required");
  await runNpm(
    ["uninstall", "--no-fund", "--no-audit", "--legacy-peer-deps", "--save", packageName],
    getPackagesDir(),
  );
  await reloadLangChainPackages();
  reloadDefaultPackages();
}

export function listPendingInstalls(): PendingInstall[] {
  const dir = pendingDir();
  if (!existsSync(dir)) return [];
  const rows: PendingInstall[] = [];
  for (const entry of readdirSync(dir)) {
    if (!entry.endsWith(".json")) continue;
    const row = readJsonFile<PendingInstall>(join(dir, entry));
    if (row && typeof row.id === "string") rows.push(row);
  }
  return rows.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
}

export function denyPackageInstall(id: string): boolean {
  return deletePending(id);
}

function writePending(spec: string, version: string | null, decision: PackageAllowDecision): PendingInstall {
  ensureDir(pendingDir());
  const pending: PendingInstall = {
    id: randomUUID(),
    spec,
    version,
    publisher: decision.publisher,
    reason: `Publisher "${decision.publisher}" is not in the package allowlist. Approve to install.`,
    createdAt: new Date().toISOString(),
  };
  writeFileSync(join(pendingDir(), `${pending.id}.json`), JSON.stringify(pending, null, 2));
  return pending;
}

function readPending(id: string): PendingInstall | null {
  return readJsonFile<PendingInstall>(join(pendingDir(), `${id}.json`));
}

function deletePending(id: string): boolean {
  const p = join(pendingDir(), `${id}.json`);
  if (!existsSync(p)) return false;
  try {
    rmSync(p, { force: true });
    return true;
  } catch {
    return false;
  }
}

async function runInstall(spec: string, version: string | null): Promise<PackageInstallResult> {
  const packagesDir = getPackagesDir();
  ensurePackagesPackageJson(packagesDir);

  const npmSpec = version ? `${spec}@${version}` : spec;
  try {
    await runNpm(["install", "--no-fund", "--no-audit", "--save", npmSpec], packagesDir);
  } catch (err) {
    if (!isPeerResolutionFailure(err)) throw toInstallError(err, spec);
    try {
      await runNpm(["install", "--no-fund", "--no-audit", "--legacy-peer-deps", "--save", npmSpec], packagesDir);
    } catch (retryErr) {
      throw toInstallError(retryErr, spec);
    }
  }

  const resolvedPackage = stripVersion(spec);
  const installedVersion = readInstalledVersion(packagesDir, resolvedPackage);
  const tools = await introspectPackage(packagesDir, resolvedPackage);
  const decision = isPackageAllowed(spec);

  await reloadLangChainPackages();
  reloadDefaultPackages();

  return { spec, publisher: decision.publisher, resolvedPackage, installedVersion, tools };
}

function isPeerResolutionFailure(err: unknown): boolean {
  return /ERESOLVE|peer dep|peer-dependenc/i.test(errorMessage(err));
}

function stripVersion(spec: string): string {
  const at = spec.indexOf("@", spec.startsWith("@") ? 1 : 0);
  return at === -1 ? spec : spec.slice(0, at);
}

function readInstalledVersion(packagesDir: string, pkg: string): string | null {
  const j = readJsonFile<{ version?: string }>(join(packagesDir, "node_modules", pkg, "package.json"));
  return typeof j?.version === "string" ? j.version : null;
}

function runNpm(args: string[], cwd: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn("npm", args, { cwd, stdio: ["ignore", "pipe", "pipe"], env: process.env });
    let stderr = "";
    child.stderr?.on("data", (b) => { stderr += b.toString(); });
    child.on("error", (err) => reject(err));
    child.on("close", (code) => {
      if (code === 0) resolve();
      else reject(new Error(`npm ${args.join(" ")} exited ${code}: ${stderr.trim().slice(0, 500)}`));
    });
  });
}

export async function introspectPackage(packagesDir: string, pkg: string): Promise<IntrospectedTool[]> {
  const pkgDir = join(packagesDir, "node_modules", pkg);
  if (!existsSync(pkgDir)) return [];

  const entries: string[] = [pkg];
  const json = readJsonFile<{ exports?: unknown }>(join(pkgDir, "package.json"));
  if (json?.exports && typeof json.exports === "object") {
    for (const key of Object.keys(json.exports as Record<string, unknown>)) {
      if (key === "." || key === "./package.json" || !key.startsWith("./")) continue;
      entries.push(`${pkg}${key.slice(1)}`);
    }
  }

  const req = operatorRequire(packagesDir);

  const seen = new Set<string>();
  const out: IntrospectedTool[] = [];

  for (const entry of entries) {
    let resolved: string;
    try {
      resolved = req.resolve(entry);
    } catch {
      continue;
    }
    if (seen.has(resolved)) continue;
    seen.add(resolved);

    let mod: Record<string, unknown>;
    try {
      mod = loadResolvedModule(req, resolved);
    } catch {
      continue;
    }

    for (const [exportName, value] of Object.entries(mod)) {
      if (typeof value !== "function") continue;
      let instance: unknown;
      try {
        instance = new (value as new (...args: unknown[]) => unknown)();
      } catch {
        continue;
      }
      if (!isStructuredTool(instance)) continue;
      out.push({
        export: exportName,
        name: instance.name,
        description: instance.description.slice(0, 500),
        requiredEnv: detectEnvVars(value as object),
      });
    }
  }

  const byName = new Map<string, IntrospectedTool>();
  for (const t of out) if (!byName.has(t.name)) byName.set(t.name, t);
  return [...byName.values()].sort((a, b) => a.name.localeCompare(b.name));
}

function detectEnvVars(ctor: object): string[] {
  let src: string;
  try { src = ctor.toString(); } catch { return []; }
  const found = new Set<string>();
  const re = /process\.env\.([A-Z][A-Z0-9_]*)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(src)) !== null) {
    if (m[1]) found.add(m[1]);
    if (found.size >= 8) break;
  }
  return [...found];
}

export function _resetPackageInstallStore(): void {
  const dir = pendingDir();
  if (!existsSync(dir)) return;
  for (const entry of readdirSync(dir)) {
    try { rmSync(join(dir, entry), { force: true }); } catch { /* ignore */ }
  }
}

export function _pendingDirForTest(): string {
  return pendingDir();
}
