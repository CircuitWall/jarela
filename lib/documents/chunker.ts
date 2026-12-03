// Plain-text chunker for document RAG (ADR-0024). Splits on blank-line
// paragraph boundaries, greedily packs paragraphs into chunks up to MAX_CHARS,
// and prepends the previous chunk's tail to each new chunk so context
// survives a split. Chars proxy tokens (≈4 per token in English): 3200 chars
// ≈ 800 tokens, well under any embedding-model limit.

const MAX_CHARS = 3200;
const OVERLAP_CHARS = 400;

export interface Chunk {
  text: string;
  start_offset: number; // byte offset (utf-8) into original text
  end_offset: number;
}

export function chunkText(text: string): Chunk[] {
  if (!text || text.length === 0) return [];

  // Split on one-or-more blank lines. Keep paragraphs with their separator
  // so offsets stay accurate.
  const paragraphs: { text: string; start: number; end: number }[] = [];
  let cursor = 0;
  for (const m of text.matchAll(/\n\s*\n/g)) {
    paragraphs.push({ text: text.slice(cursor, m.index), start: cursor, end: m.index });
    cursor = m.index + m[0].length;
  }
  if (cursor < text.length) {
    paragraphs.push({ text: text.slice(cursor), start: cursor, end: text.length });
  }

  const chunks: Chunk[] = [];
  let buf: { text: string; start: number; end: number } | null = null;

  for (const p of paragraphs) {
    if (!buf) {
      buf = { text: p.text, start: p.start, end: p.end };
      continue;
    }
    if (buf.text.length + 2 + p.text.length <= MAX_CHARS) {
      buf.text = `${buf.text}\n\n${p.text}`;
      buf.end = p.end;
    } else {
      chunks.push({ text: buf.text, start_offset: buf.start, end_offset: buf.end });
      // Overlap: take the tail of the previous chunk.
      const tail = buf.text.slice(Math.max(0, buf.text.length - OVERLAP_CHARS));
      buf = {
        text: `${tail}\n\n${p.text}`,
        // Anchor the new chunk's start_offset at the paragraph that's
        // logically new — the overlap tail is prepended for context only.
        start: p.start,
        end: p.end,
      };
    }
  }
  if (buf) {
    chunks.push({ text: buf.text, start_offset: buf.start, end_offset: buf.end });
  }

  // If a single paragraph is bigger than MAX_CHARS, the above will emit it
  // as one over-sized chunk. Split it on character boundaries as a last
  // resort so we don't exceed the embedding model's input limit.
  const out: Chunk[] = [];
  for (const c of chunks) {
    if (c.text.length <= MAX_CHARS) {
      out.push(c);
      continue;
    }
    let pos = 0;
    while (pos < c.text.length) {
      const end = Math.min(pos + MAX_CHARS, c.text.length);
      out.push({
        text: c.text.slice(pos, end),
        start_offset: c.start_offset + pos,
        end_offset: c.start_offset + end,
      });
      if (end === c.text.length) break;
      pos = Math.max(0, end - OVERLAP_CHARS);
    }
  }
  return out;
}
