function storage(): Storage | null {
  if (typeof window === "undefined") return null;
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

export function readBrowserValue(key: string): string | null {
  try {
    return storage()?.getItem(key) ?? null;
  } catch {
    return null;
  }
}

export function writeBrowserValue(key: string, value: string): void {
  try {
    storage()?.setItem(key, value);
  } catch {
    // Quota or privacy-mode failures leave the preference at its default.
  }
}

export function removeBrowserValue(key: string): void {
  try {
    storage()?.removeItem(key);
  } catch {
    // Best effort; a failed removal cannot corrupt in-memory state.
  }
}
