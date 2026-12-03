export function getOrCreateGlobal<T>(key: string, factory: () => T): T {
  const g = globalThis as unknown as Record<string, unknown>;
  if (g[key] === undefined) g[key] = factory();
  return g[key] as T;
}
