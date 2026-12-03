/**
 * Package auth resolver registry. `setPackageAuthResolver(id, fn)` is called
 * once per package at registration time, and cross-module callers (health
 * probes, document-RAG indexers) look it up via `resolvePackageAuth<T>(id)`
 * instead of importing per-adapter resolvers. The id is the `INTEGRATIONS`
 * key (lib/stores/integrations.ts), so one string drives the credentials
 * panel, the DB row, and the auth probe.
 */

/**
 * A resolver may be async when credential resolution needs I/O (e.g. an
 * OAuth token refresh). Callers `await` the result either way — awaiting a
 * plain value is a no-op.
 */
export type PackageAuthResult<T> = T | { error: string };
type Resolver<T> = () => PackageAuthResult<T> | Promise<PackageAuthResult<T>>;

const resolvers = new Map<string, Resolver<unknown>>();

export function setPackageAuthResolver<T>(id: string, fn: Resolver<T>): void {
  resolvers.set(id, fn as Resolver<unknown>);
}

export function resolvePackageAuth<T>(id: string): PackageAuthResult<T> | Promise<PackageAuthResult<T>> {
  const fn = resolvers.get(id);
  if (!fn) {
    return { error: `package "${id}" is not registered (no auth resolver available)` };
  }
  return fn() as PackageAuthResult<T> | Promise<PackageAuthResult<T>>;
}

/** @internal — test-only. */
export function _clearPackageAuthResolvers(): void {
  resolvers.clear();
}

/** @internal — test-only. */
export function _listRegisteredPackageAuthIds(): string[] {
  return [...resolvers.keys()].sort();
}
