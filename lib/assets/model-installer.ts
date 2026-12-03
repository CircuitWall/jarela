// ADR-0101, ADR-0131
import { existsSync, statSync } from "node:fs";
import { join, resolve, sep } from "node:path";

export type ModelState = "ready" | "downloading" | "failed" | "missing";

export interface ModelStatus {
  state: ModelState;
  source?: "bundled" | "downloaded";
  totalBytes: number;
  error?: string;
}

export class ModelNotReadyError extends Error {
  readonly transient = true;
}

interface DownloadState {
  promise?: Promise<string>;
  error?: string;
  failedAt?: number;
}

export interface ModelInstallerOptions {
  label: string;
  resolveDataDir: () => string;
  dataSubdir: string;
  bundledSubdir: string;
  files: ReadonlyArray<{ path: string; size: number }>;
  totalBytes: number;
  modelDir: (assetsRoot: string) => string;
  disabledEnv: string;
  stateKey: string;
  ensure: (assetsRoot: string, options: { timeoutMs: number }) => Promise<unknown>;
  downloadingMessage: string;
  failedMessage: (error: string) => string;
  disabledMessage: (env: string) => string;
  logTag: string;
  timeoutMs?: number;
  retryCooldownMs?: number;
}

export interface ModelInstaller {
  downloadedRoot(): string;
  isDownloadDisabled(): boolean;
  getStatus(): ModelStatus;
  startDownload(options?: { force?: boolean }): Promise<string>;
  requireRoot(): string;
}

const DEFAULT_TIMEOUT_MS = 10 * 60_000;
const DEFAULT_RETRY_COOLDOWN_MS = 5 * 60_000;

function withTrailingSep(path: string): string {
  return path.endsWith(sep) ? path : `${path}${sep}`;
}

export function createModelInstaller(options: ModelInstallerOptions): ModelInstaller {
  const { timeoutMs = DEFAULT_TIMEOUT_MS, retryCooldownMs = DEFAULT_RETRY_COOLDOWN_MS } = options;
  const { label, stateKey, files, totalBytes, disabledEnv, disabledMessage, failedMessage, logTag } = options;

  const globals = globalThis as typeof globalThis & { [key: string]: DownloadState | undefined };

  function state(): DownloadState {
    globals[stateKey] ??= {};
    return globals[stateKey] as DownloadState;
  }

  function downloadedRoot(): string {
    return join(options.resolveDataDir(), options.dataSubdir);
  }

  function bundledRoots(): string[] {
    return [
      resolve(process.cwd(), options.bundledSubdir),
      resolve(process.cwd(), ".next", "standalone", options.bundledSubdir),
    ];
  }

  function hasCompleteModel(root: string): boolean {
    return files.every((file) => {
      const path = join(options.modelDir(root), file.path);
      return existsSync(path) && statSync(path).size === file.size;
    });
  }

  function findRoot(): { root: string; source: "bundled" | "downloaded" } | null {
    for (const root of bundledRoots()) {
      if (hasCompleteModel(root)) return { root, source: "bundled" };
    }
    const downloaded = downloadedRoot();
    return hasCompleteModel(downloaded) ? { root: downloaded, source: "downloaded" } : null;
  }

  function isDownloadDisabled(): boolean {
    return process.env[disabledEnv] === "0";
  }

  function getStatus(): ModelStatus {
    const found = findRoot();
    if (found) return { state: "ready", source: found.source, totalBytes };
    const current = state();
    if (current.promise) return { state: "downloading", totalBytes };
    if (isDownloadDisabled()) return { state: "missing", totalBytes, error: disabledMessage(disabledEnv) };
    if (current.error) return { state: "failed", totalBytes, error: current.error };
    return { state: "missing", totalBytes };
  }

  function startDownload({ force = false } = {}): Promise<string> {
    const found = findRoot();
    if (found) return Promise.resolve(withTrailingSep(found.root));
    const current = state();
    if (current.promise) return current.promise;
    if (isDownloadDisabled()) return Promise.reject(new Error(disabledMessage(disabledEnv)));
    if (!force && current.failedAt && Date.now() - current.failedAt < retryCooldownMs) {
      return Promise.reject(new ModelNotReadyError(failedMessage(current.error ?? "unknown error")));
    }
    const root = downloadedRoot();
    current.error = undefined;
    current.failedAt = undefined;
    current.promise = options.ensure(root, { timeoutMs })
      .then(() => {
        console.info(`${logTag} downloaded the ${label} into ${root}`);
        return withTrailingSep(root);
      })
      .catch((err: unknown) => {
        current.error = err instanceof Error ? err.message : String(err);
        current.failedAt = Date.now();
        console.warn(`${logTag} ${label} download failed:`, current.error);
        throw err;
      })
      .finally(() => {
        current.promise = undefined;
      });
    return current.promise;
  }

  function requireRoot(): string {
    const found = findRoot();
    if (found) return withTrailingSep(found.root);
    if (isDownloadDisabled()) throw new Error(disabledMessage(disabledEnv));
    startDownload().catch(() => {});
    const status = getStatus();
    throw new ModelNotReadyError(status.state === "failed"
      ? failedMessage(status.error ?? "unknown error")
      : options.downloadingMessage);
  }

  return { downloadedRoot, isDownloadDisabled, getStatus, startDownload, requireRoot };
}
