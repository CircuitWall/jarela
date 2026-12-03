const MAX_LABEL_CHARS = 80;

export function httpsUrlOrNull(url: string | null | undefined): string | null {
  if (!url) return null;
  try {
    const parsed = new URL(url);
    return parsed.protocol === "https:" ? parsed.href : null;
  } catch {
    return null;
  }
}

function markdownLabel(label: string | null | undefined, fallback: string): string {
  const flat = (label ?? "").replace(/\s+/g, " ").trim();
  const capped = flat.length > MAX_LABEL_CHARS ? `${flat.slice(0, MAX_LABEL_CHARS - 1).trimEnd()}…` : flat;
  return (capped || fallback).replace(/[\\[\]]/g, (c) => `\\${c}`);
}

function markdownDestination(url: string): string {
  return url.replace(/[()\s<>]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase().padStart(2, "0")}`);
}

export function citeAs(
  label: string | null | undefined,
  url: string | null | undefined,
  fallbackLabel = "source",
): string | null {
  const safe = httpsUrlOrNull(url);
  if (!safe) return null;
  return `[${markdownLabel(label, fallbackLabel)}](${markdownDestination(safe)})`;
}
