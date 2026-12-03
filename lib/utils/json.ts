// JSON.parse with a fallback for malformed input (e.g. an HTML 502 page).
export function parseJsonSafe<T>(text: string, fallback: T): T;
export function parseJsonSafe<T>(text: string): T | undefined;
export function parseJsonSafe<T>(text: string, fallback?: T): T | undefined {
  try {
    return JSON.parse(text) as T;
  } catch {
    return fallback;
  }
}

export function parseJsonArray<T>(text: string | null | undefined): T[] | null {
  if (!text) return null;
  const parsed = parseJsonSafe<unknown>(text);
  return Array.isArray(parsed) ? parsed as T[] : null;
}
