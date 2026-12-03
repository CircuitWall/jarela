// Cheap regex-only HTML → plain text. By default all whitespace collapses
// (web prose); `preserveParagraphs` keeps br/p line breaks (email bodies).
export function stripHtml(html: string, opts?: { preserveParagraphs?: boolean }): string {
  let s = html
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<noscript[\s\S]*?<\/noscript>/gi, " ")
    .replace(/<!--[\s\S]*?-->/g, " ");

  if (opts?.preserveParagraphs) {
    s = s
      .replace(/<br\s*\/?>/gi, "\n")
      .replace(/<\/p>/gi, "\n\n");
    // Remove tags without spaces so the injected newlines stay clean.
    s = s.replace(/<\/?[^>]+>/g, "");
  } else {
    // Tags become spaces so adjacent words don't merge.
    s = s.replace(/<\/?[^>]+>/g, " ");
  }

  s = decodeHtmlEntities(s);

  s = opts?.preserveParagraphs
    ? s.replace(/[ \t]+/g, " ").replace(/\n{3,}/g, "\n\n")
    : s.replace(/\s+/g, " ");

  return s.trim();
}

export function decodeHtmlEntities(s: string): string {
  return s
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'");
}
