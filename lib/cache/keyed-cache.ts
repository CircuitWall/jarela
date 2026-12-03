export interface KeyedCacheOptions<T> {
  ttlMs: number;
  load: () => T;
  key?: () => string;
}

export interface KeyedCache<T> {
  get(): T;
  invalidate(): void;
}

export function createKeyedCache<T>({ ttlMs, load, key }: KeyedCacheOptions<T>): KeyedCache<T> {
  let entry: { value: T; ts: number; key: string } | null = null;

  return {
    get(): T {
      const currentKey = key ? key() : "";
      const now = Date.now();
      if (entry && entry.key === currentKey && now - entry.ts < ttlMs) return entry.value;
      const value = load();
      entry = { value, ts: now, key: currentKey };
      return value;
    },
    invalidate(): void {
      entry = null;
    },
  };
}

export interface ContentCache<T> {
  get(key: string): T | undefined;
  set(key: string, value: T): void;
  has(key: string): boolean;
  readonly size: number;
  clear(): void;
}

export function createContentCache<T>(maxEntries: number): ContentCache<T> {
  const entries = new Map<string, T>();

  return {
    get(key: string): T | undefined {
      if (!entries.has(key)) return undefined;
      const value = entries.get(key) as T;
      entries.delete(key);
      entries.set(key, value);
      return value;
    },
    set(key: string, value: T): void {
      if (entries.has(key)) entries.delete(key);
      entries.set(key, value);
      while (entries.size > maxEntries) {
        const oldest = entries.keys().next();
        if (oldest.done) break;
        entries.delete(oldest.value);
      }
    },
    has(key: string): boolean {
      return entries.has(key);
    },
    get size(): number {
      return entries.size;
    },
    clear(): void {
      entries.clear();
    },
  };
}
