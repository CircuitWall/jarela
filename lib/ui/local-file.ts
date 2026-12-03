const LOCALHOST_NAMES = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);

function hasExplicitFilePrefix(value: string): boolean {
  return /^file:\/\//i.test(value) || /^[A-Za-z]:[\\/]/.test(value) || value.startsWith("~/") || value.startsWith("~\\");
}

export function isLikelyLocalFileHref(href: string): boolean {
  if (!href || href.startsWith("#")) return false;
  if (/^(mailto|tel|javascript|data|blob):/i.test(href)) return false;
  if (hasExplicitFilePrefix(href)) return true;
  if (/^https?:\/\//i.test(href)) {
    try {
      const url = new URL(href);
      if (!LOCALHOST_NAMES.has(url.hostname)) return false;
      return !/^\/(api|_next)(\/|$)/.test(url.pathname);
    } catch {
      return false;
    }
  }
  if (href.startsWith("/")) return false;
  if (/^[a-z][a-z0-9+.-]*:/i.test(href)) return false;
  return /(^\.\.?[\\/]|[\\/]|\.[A-Za-z0-9]{1,12}(?:[?#]|$))/.test(href);
}

export function isLocalFilePath(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed) return false;
  if (/[\\/]$/.test(trimmed) && !/^[A-Za-z]:[\\/]$/.test(trimmed)) return false;
  if (/^(mailto|tel|javascript|data|blob):/i.test(trimmed)) return false;
  if (hasExplicitFilePrefix(trimmed)) return true;
  if (/^[a-z][a-z0-9+.-]*:/i.test(trimmed)) return false;
  if (/^\/(api|_next)(\/|$)/.test(trimmed) || trimmed.startsWith("/?")) return false;
  return trimmed.includes("/") || trimmed.includes("\\");
}

export function isLocalFileToken(value: string): boolean {
  const trimmed = value.trim();
  if (!isLocalFilePath(trimmed)) return false;
  if (hasExplicitFilePrefix(trimmed)) return true;
  return /\.[A-Za-z0-9]{1,12}$/.test(trimmed.replace(/[?#].*$/, ""));
}

export async function openLocalFile(href: string, threadId?: string | null): Promise<void> {
  const res = await fetch("/api/v1/local-file", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ href, thread_id: threadId ?? undefined }),
  });
  if (res.ok) return;
  const body = await res.json().catch(() => ({} as { error?: unknown }));
  throw new Error(typeof body.error === "string" ? body.error : `HTTP ${res.status}`);
}
