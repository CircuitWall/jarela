// Pin state to globalThis so it survives Next.js dev hot-reload (otherwise
// live closures keep the old containers and go silently dead). `key` must be
// app-unique; prefer a "__jarela_<name>" prefix.
export function getOrCreateGlobal<T>(key: string, factory: () => T): T {
  const g = globalThis as unknown as Record<string, unknown>;
  if (g[key] === undefined) g[key] = factory();
  return g[key] as T;
}
