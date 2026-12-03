// Masker + rehydrator. A MaskContext is a run-scoped value⇆token map, so
// the same value gets a stable «SECRET:<id> type=<hint>» across turns.
// Rehydration must run on streamed assistant text and on tool-call
// arguments before dispatch; missing either leaks placeholders or breaks tools.

import { detectMatches, scanJson, type Match } from "./detect";
import type { RedactionConfig } from "./patterns";

export interface RedactionSummaryEntry {
  type_hint: string;
  count: number;
}
export type RedactionSummary = RedactionSummaryEntry[];

/** Sum per-type counts across summaries, in first-seen type order. */
export function mergeSummaries(...lists: RedactionSummary[]): RedactionSummary {
  const totals = new Map<string, number>();
  for (const s of lists) {
    for (const e of s) totals.set(e.type_hint, (totals.get(e.type_hint) ?? 0) + e.count);
  }
  return Array.from(totals.entries()).map(([type_hint, count]) => ({ type_hint, count }));
}

export interface MaskResult {
  text: string;
  summary: RedactionSummary;
}

export interface MaskContext {
  /** Mask sensitive content in a raw string. */
  maskText(text: string): MaskResult;
  /** Mask sensitive content in a JSON-shaped value (skips field_name_allowlist keys). Returns a JSON string. */
  maskJson(value: unknown): MaskResult;
  /** Replace «SECRET:<id> ...» placeholders with their original values. */
  rehydrate(text: string): string;
  /** True iff at least one value has been masked in this context. */
  hasMaskedValues(): boolean;
}

// Matches `«SECRET:<id> ...»` with anything (or nothing) between the id and
// the closing brace, so the rehydrator stays compatible with future metadata
// additions and ignores model-emitted typos in the trailing fields.
export const PLACEHOLDER_RE = /«SECRET:([a-z0-9]+)[^»]*»/g;

// Non-leaking fingerprint so the agent can match placeholders across
// contexts (`id` is only stable within one). Exposes ~10% of the chars,
// at least one at each end, e.g. `len=51 head=sk- tail=AB`.
function fingerprint(value: string): { head: string; tail: string; len: number } {
  const len = value.length;
  const tenPct = Math.floor(len * 0.1);
  const expose = Math.min(Math.max(2, tenPct), Math.max(0, len - 1));
  const headLen = Math.ceil(expose / 2);
  const tailLen = expose - headLen;
  return {
    head: value.slice(0, headLen),
    tail: tailLen > 0 ? value.slice(-tailLen) : "",
    len,
  };
}

export function createMaskContext(config: RedactionConfig): MaskContext {
  const valueToId = new Map<string, string>();
  const idToValue = new Map<string, string>();
  let counter = 0;

  function mintId(): string {
    counter += 1;
    // base36 keeps placeholders compact.
    return counter.toString(36);
  }

  function tokenForValue(value: string, typeHint: string): string {
    let id = valueToId.get(value);
    if (id === undefined) {
      id = mintId();
      valueToId.set(value, id);
      idToValue.set(id, value);
    }
    const fp = fingerprint(value);
    return `«SECRET:${id} type=${typeHint} len=${fp.len} head=${fp.head} tail=${fp.tail}»`;
  }

  function applyMatches(text: string, matches: Match[]): MaskResult {
    if (matches.length === 0) return { text, summary: [] };
    // Payloads can be masked twice (chat model, then the provider layer);
    // never re-mask text that is already a placeholder.
    const placeholders = Array.from(text.matchAll(PLACEHOLDER_RE), (p) => [p.index, p.index + p[0].length]);
    const sorted = matches
      .filter((m) => !placeholders.some(([start, end]) => m.start < end && m.end > start))
      .sort((a, b) => a.start - b.start);
    if (sorted.length === 0) return { text, summary: [] };
    const counts = new Map<string, number>();
    const out: string[] = [];
    let i = 0;
    for (const m of sorted) {
      if (m.start < i) continue; // safety against unsorted overlap
      out.push(text.slice(i, m.start));
      out.push(tokenForValue(m.value, m.type_hint));
      counts.set(m.type_hint, (counts.get(m.type_hint) ?? 0) + 1);
      i = m.end;
    }
    out.push(text.slice(i));
    const summary: RedactionSummary = Array.from(counts.entries()).map(
      ([type_hint, count]) => ({ type_hint, count }),
    );
    return { text: out.join(""), summary };
  }

  return {
    maskText(text: string): MaskResult {
      const matches = detectMatches(text, config);
      return applyMatches(text, matches);
    },

    maskJson(value: unknown): MaskResult {
      const { text, matches } = scanJson(value, config);
      return applyMatches(text, matches);
    },

    rehydrate(text: string): string {
      if (idToValue.size === 0) return text;
      return text.replace(PLACEHOLDER_RE, (whole, id: string) => {
        const original = idToValue.get(id);
        return original ?? whole;
      });
    },

    hasMaskedValues(): boolean {
      return idToValue.size > 0;
    },
  };
}
