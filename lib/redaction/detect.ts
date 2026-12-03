// Detection layer: configured regex patterns (optionally checked by a named
// validator) plus high-entropy and digit-run heuristics. Returns
// non-overlapping matches sorted by start offset (see resolveOverlaps).

import { VALIDATORS, WORD_PIECE } from "./validators";
import type { RedactionConfig } from "./patterns";

export interface Match {
  start: number;
  end: number;
  value: string;
  type_hint: string;
  source: "pattern" | "heuristic";
  pattern_name?: string;
}

// Compile each source; invalid user-supplied patterns are skipped.
function compileAll(sources: readonly string[]): RegExp[] {
  return sources
    .map((p) => {
      try { return new RegExp(p); } catch { return null; }
    })
    .filter((re): re is RegExp => re !== null);
}

export function detectMatches(text: string, config: RedactionConfig): Match[] {
  const raw: Match[] = [];

  for (const p of config.patterns) {
    if (!p.enabled) continue;
    let re: RegExp;
    try {
      re = new RegExp(p.regex, "g");
    } catch {
      continue;
    }
    const validator = p.validator ? VALIDATORS[p.validator] : null;
    let m: RegExpExecArray | null;
    while ((m = re.exec(text)) !== null) {
      if (m[0].length === 0) {
        re.lastIndex++;
        continue;
      }
      if (validator && !validator(m[0])) continue;
      raw.push({
        start: m.index,
        end: m.index + m[0].length,
        value: m[0],
        type_hint: p.type_hint,
        source: "pattern",
        pattern_name: p.name,
      });
    }
  }

  const heuristic = config.heuristics.high_entropy;
  if (heuristic.enabled) {
    let charClass: RegExp;
    try {
      charClass = new RegExp(`${heuristic.char_class}+`, "g");
    } catch {
      charClass = /[A-Za-z0-9_=+/.-]+/g;
    }
    const excludes = compileAll(heuristic.exclude_patterns);

    let m: RegExpExecArray | null;
    while ((m = charClass.exec(text)) !== null) {
      const value = m[0];
      if (value.length < heuristic.min_length) continue;
      if (shannonEntropy(value) < heuristic.min_entropy) continue;
      if (excludes.some((re) => re.test(value))) continue;
      if (isWordShaped(value)) continue;
      raw.push({
        start: m.index,
        end: m.index + value.length,
        value,
        type_hint: "unknown_long_string",
        source: "heuristic",
      });
    }
  }

  const digitRun = config.heuristics.digit_run;
  if (digitRun?.enabled) {
    // Escape each separator so a user-supplied `.` or `-` can't break the class.
    const sepClass = digitRun.separators
      .split("")
      .map((c) => c.replace(/[\\\]\-^]/g, "\\$&"))
      .join("");
    let runRe: RegExp;
    try {
      // Skip digits embedded in a larger alphanumeric token (UUIDs, SHAs,
      // ULIDs): the entropy heuristic handles those.
      runRe = new RegExp(`(?<![A-Za-z0-9])[\\d${sepClass}]+(?![A-Za-z0-9])`, "g");
    } catch {
      runRe = /(?<![A-Za-z0-9])[\d\s\-.]+(?![A-Za-z0-9])/g;
    }
    const digitExcludes = compileAll(digitRun.exclude_patterns);

    // A digit run inside a token the entropy excludes reject (UUID, SHA,
    // ULID, uuid=…) is rejected too.
    const broadCharRe = /[A-Za-z0-9_=+/.\-]/;
    const broadExcludes = compileAll(config.heuristics.high_entropy.exclude_patterns);

    let m: RegExpExecArray | null;
    while ((m = runRe.exec(text)) !== null) {
      const raw0 = m[0];
      // Trim edge separators; only the digit count gates the match.
      const value = raw0.replace(/^[^\d]+|[^\d]+$/g, "");
      if (value.length === 0) continue;
      const digits = value.replace(/\D/g, "");
      if (digits.length < digitRun.min_digits) continue;
      // First and last groups need 2+ digits: rejects a stray digit glued
      // to another number (`4 1234567`) but keeps cards, phones, bare runs.
      const groups = value.split(/\D+/).filter((g) => g.length > 0);
      if (groups[0].length < 2 || groups[groups.length - 1].length < 2) continue;
      if (digitExcludes.some((re) => re.test(value))) continue;
      let exStart = m.index;
      let exEnd = m.index + raw0.length;
      while (exStart > 0 && broadCharRe.test(text[exStart - 1])) exStart--;
      while (exEnd < text.length && broadCharRe.test(text[exEnd])) exEnd++;
      if (exStart !== m.index || exEnd !== m.index + raw0.length) {
        const broadToken = text.slice(exStart, exEnd);
        if (broadExcludes.some((re) => re.test(broadToken))) continue;
        // Numeric ids inside a URL or path (`/actions/runs/40131489834`)
        // are resource ids, not account numbers.
        if (broadToken.includes("/") && isWordShaped(broadToken)) continue;
      }
      const offset = raw0.indexOf(value);
      raw.push({
        start: m.index + offset,
        end: m.index + offset + value.length,
        value,
        type_hint: "unknown_digit_run",
        source: "heuristic",
      });
    }
  }

  return resolveOverlaps(tagUrlHeuristicMatches(text, dropAppFileRefs(text, raw)));
}

// Jarela mints these file paths itself (screenshots, attachments, generated
// images). Their UUIDs clear the entropy bar, but masking them would break
// the model's and UI's references to the file, and nothing in a
// server-generated name is sensitive.
const APP_FILE_REF = /\/api\/v1\/files\/[A-Za-z0-9._-]+/g;

function dropAppFileRefs(text: string, matches: Match[]): Match[] {
  if (matches.length === 0) return matches;
  const spans: Array<[number, number]> = [];
  for (const m of text.matchAll(APP_FILE_REF)) {
    const start = m.index ?? 0;
    spans.push([start, start + m[0].length]);
  }
  if (spans.length === 0) return matches;
  return matches.filter((match) => !spans.some(([start, end]) => match.start >= start && match.end <= end));
}

// A heuristic match inside a URL becomes one `url` match covering the whole
// URL, so the model gets a single placeholder it can pass to a fetch tool
// (rehydrated before execution). Explicit patterns still win inside URLs.
const URL_SPAN =
  /(?:\b[a-z][a-z0-9+.-]*:\/\/|(?<![\w:])\/\/|(?<![\w.])www\.)[^\s<>"'`]+/gi;

function tagUrlHeuristicMatches(text: string, matches: Match[]): Match[] {
  if (matches.length === 0) return matches;
  const spans: Array<[number, number]> = [];
  for (const m of text.matchAll(URL_SPAN)) {
    const start = m.index ?? 0;
    // Drop trailing prose punctuation (Markdown `)`, sentence `.`, etc.) so
    // the rehydrated URL is directly usable as a tool argument.
    const value = m[0].replace(/[.,;:!?)\]]+$/, "");
    spans.push([start, start + value.length]);
  }
  if (spans.length === 0) return matches;
  return matches.map((match) => {
    if (match.source !== "heuristic") return match;
    const span = spans.find(([start, end]) => match.start >= start && match.end <= end);
    if (!span) return match;
    const [start, end] = span;
    return {
      ...match,
      start,
      end,
      value: text.slice(start, end),
      type_hint: "url",
    };
  });
}

// URLs, paths, file names, and slugs clear the entropy bar, but every
// separator-delimited piece is an ordinary word, number, or short fragment.
// Random secrets have at least one long mixed piece, so they never qualify.
export function isWordShaped(value: string): boolean {
  const pieces = value.split(/[/._=+-]+/).filter((p) => p.length > 0);
  return pieces.length > 1 && pieces.every((p) => p.length <= 5 || WORD_PIECE.test(p));
}

// Shannon entropy in bits/char.
export function shannonEntropy(s: string): number {
  if (s.length === 0) return 0;
  const counts: Record<string, number> = {};
  for (const ch of s) counts[ch] = (counts[ch] ?? 0) + 1;
  let h = 0;
  const len = s.length;
  for (const k of Object.keys(counts)) {
    const p = counts[k] / len;
    h -= p * Math.log2(p);
  }
  return h;
}

// Greedy overlap resolution, highest priority first: pattern beats
// heuristic, then longer wins, then earlier wins. Returned sorted by start.
function resolveOverlaps(matches: Match[]): Match[] {
  if (matches.length <= 1) return matches.slice().sort((a, b) => a.start - b.start);
  const ordered = matches.slice().sort((a, b) => {
    if (a.source !== b.source) return a.source === "pattern" ? -1 : 1;
    const aLen = a.end - a.start;
    const bLen = b.end - b.start;
    if (aLen !== bLen) return bLen - aLen;
    return a.start - b.start;
  });
  const kept: Match[] = [];
  for (const m of ordered) {
    const overlaps = kept.some((k) => m.start < k.end && k.start < m.end);
    if (!overlaps) kept.push(m);
  }
  return kept.sort((a, b) => a.start - b.start);
}

// JSON walker: skips values whose key is in `field_name_allowlist`.
// Match offsets refer to the returned re-serialized `text`.
export interface JsonScanResult {
  /** The JSON re-serialized so offsets in `matches` are valid against it. */
  text: string;
  matches: Match[];
}

export function scanJson(value: unknown, config: RedactionConfig): JsonScanResult {
  const allowlist = new Set(config.field_name_allowlist);
  const segments: string[] = [];
  const matches: Match[] = [];
  let cursor = 0;

  function emit(s: string): void {
    segments.push(s);
    cursor += s.length;
  }

  function walk(v: unknown, parentKey: string | null): void {
    if (v === null) return emit("null");
    if (typeof v === "string") {
      const skip = parentKey != null && allowlist.has(parentKey);
      const start = cursor;
      const json = JSON.stringify(v);
      emit(json);
      if (skip) return;
      // Offsets map into the JSON literal (+1 for the opening quote).
      // Escape sequences make this a slight under-count, which still masks
      // cleanly: escaped characters never appear inside a matched secret.
      const inner = detectMatches(v, config);
      for (const m of inner) {
        matches.push({
          ...m,
          start: start + 1 + m.start,
          end: start + 1 + m.end,
        });
      }
      return;
    }
    if (typeof v === "number" || typeof v === "boolean") return emit(JSON.stringify(v));
    if (Array.isArray(v)) {
      emit("[");
      for (let i = 0; i < v.length; i++) {
        if (i > 0) emit(",");
        walk(v[i], null);
      }
      emit("]");
      return;
    }
    if (typeof v === "object") {
      emit("{");
      const entries = Object.entries(v as Record<string, unknown>);
      for (let i = 0; i < entries.length; i++) {
        if (i > 0) emit(",");
        const [k, child] = entries[i];
        emit(JSON.stringify(k));
        emit(":");
        walk(child, k);
      }
      emit("}");
      return;
    }
    emit("null");
  }

  walk(value, /* parentKey */ null);
  return { text: segments.join(""), matches };
}
