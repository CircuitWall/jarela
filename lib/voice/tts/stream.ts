import { cleanSpeechChunk } from "./text";

const FENCE = "```";
const DEFAULT_MAX_CHARS = 180;

const BOUNDARY_RE = /[.!?…](?=["'”’)\]]*\s)|\n\s*\n/g;
const SENTENCE_SPLIT_RE = /(?<=[.!?…])\s+/;

export interface StreamingSpeechSplitter {
  take(buffer: string, options?: { flush?: boolean }): string[];
  reset(): void;
}

export interface StreamingSpeechConfig {
  maxChars?: number;
}

function lastBoundary(text: string): number {
  BOUNDARY_RE.lastIndex = 0;
  let boundary = 0;
  let match: RegExpExecArray | null;
  while ((match = BOUNDARY_RE.exec(text)) !== null) boundary = match.index + match[0].length;
  return boundary;
}

function speakableSlices(raw: string): string[] {
  return raw.split(SENTENCE_SPLIT_RE).map((piece) => cleanSpeechChunk(piece)).filter(Boolean);
}

export function createStreamingSpeechSplitter(config: StreamingSpeechConfig = {}): StreamingSpeechSplitter {
  const maxChars = config.maxChars ?? DEFAULT_MAX_CHARS;
  let cursor = 0;
  let inFence = false;
  let pending = "";

  function harvest(force: boolean, out: string[]): void {
    const boundary = lastBoundary(pending);
    if (boundary > 0) {
      out.push(...speakableSlices(pending.slice(0, boundary)));
      pending = pending.slice(boundary);
    }
    while (pending.length > maxChars) {
      const space = pending.lastIndexOf(" ", maxChars);
      const cut = space > 0 ? space : maxChars;
      out.push(...speakableSlices(pending.slice(0, cut)));
      pending = pending.slice(cut);
    }
    if (force && pending) {
      out.push(...speakableSlices(pending));
      pending = "";
    }
  }

  return {
    take(buffer, options = {}) {
      const out: string[] = [];
      while (cursor < buffer.length) {
        if (inFence) {
          const close = buffer.indexOf(FENCE, cursor);
          if (close === -1) {
            cursor = buffer.length;
            break;
          }
          inFence = false;
          cursor = close + FENCE.length;
          continue;
        }
        const open = buffer.indexOf(FENCE, cursor);
        const end = open === -1 ? buffer.length : open;
        if (end > cursor) {
          pending += buffer.slice(cursor, end);
          cursor = end;
          harvest(false, out);
          continue;
        }
        harvest(true, out);
        inFence = true;
        cursor += FENCE.length;
      }
      if (options.flush) harvest(true, out);
      return out;
    },
    reset() {
      cursor = 0;
      inFence = false;
      pending = "";
    },
  };
}
