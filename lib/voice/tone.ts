const TONE_PATTERN = String.raw`\[\[\s*tone\s*:\s*([^\]\n]{1,120}?)\s*\]\]`;
const VOCAL_TAG_PATTERN = String.raw`<\/?\s*(?:short pause|pause|sigh|laugh|gasp|cough|breath|chuckle|groan|sob)\s*\/?>`;
const FENCE = /^\s*(?:```|~~~)/;

export interface VoiceDirectives {
  text: string;
  style: string | null;
}

export interface ParseDirectiveOptions {
  keepVocalTags?: boolean;
}

function cleanStyle(value: string): string | null {
  return value.trim().replace(/\s+/g, " ") || null;
}

export function parseVoiceDirectives(raw: string, options: ParseDirectiveOptions = {}): VoiceDirectives {
  let style: string | null = null;
  let inFence = false;
  const lines: string[] = [];

  for (const line of raw.split("\n")) {
    const fence = FENCE.test(line);
    if (fence) inFence = !inFence;
    if (fence || inFence) {
      lines.push(line);
      continue;
    }

    const wholeLine = line.match(new RegExp(`^[\\t ]*${TONE_PATTERN}[\\t ]*$`, "i"));
    if (wholeLine) {
      style ??= cleanStyle(wholeLine[1]);
      continue;
    }

    let changed = false;
    let next = line.replace(new RegExp(TONE_PATTERN, "gi"), (_match, value: string) => {
      style ??= cleanStyle(value);
      changed = true;
      return "";
    });
    if (!options.keepVocalTags) {
      next = next.replace(new RegExp(VOCAL_TAG_PATTERN, "gi"), () => {
        changed = true;
        return "";
      });
    }
    if (changed) {
      next = next.replace(/(\S)[ \t]{2,}/g, "$1 ").replace(/[ \t]+$/, "");
      if (!next.trim()) continue;
    }
    lines.push(next);
  }

  return { text: lines.join("\n").replace(/^\n+/, "").trim(), style };
}

export function stripVoiceDirectives(raw: string): string {
  return hasVoiceDirectives(raw) ? parseVoiceDirectives(raw).text : raw;
}

export function hasVoiceDirectives(raw: string): boolean {
  return new RegExp(TONE_PATTERN, "i").test(raw) || new RegExp(VOCAL_TAG_PATTERN, "i").test(raw);
}
