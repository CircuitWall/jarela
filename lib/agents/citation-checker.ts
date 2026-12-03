// Citation source-manifest and verdict parsing helpers. The unified
// action-evidence classifier owns the model call and resolves markers
// against the same manifest that is persisted with the result.

import type { PersistedToolEvent } from "@/lib/stores/threads";
import { listMemory } from "@/lib/stores/memory";
import { isSensitiveMemoryNamespace } from "@/lib/crypto/sensitive";
import os from "node:os";

export interface CitationClaim {
  text: string;
  marker: number | null;
  link: string | null;
  verified: boolean;
  reason: string;
  /** Checker-judged load-bearing-ness; colours the UI reference panel. */
  impact: "high" | "med" | "low";
}

export interface SourceManifestEntry {
  n: number;
  label: string;
  href: string;
}

export interface CitationVerdict {
  checker_model: string;
  claims: CitationClaim[];
  unverified_links: string[];
}

// Tools whose calls/results contribute visited URLs or paths (memory hits are
// notes, not provenance). Listing/search tools count only their CALL args, or
// one `file_list` would flood the manifest with paths never opened.
const SOURCE_PRODUCING_TOOLS_CALL = new Set([
  "file_read", "file_edit", "file_multi_edit", "file_write",
  "file_list", "file_grep", "file_glob", "file_stat",
  "web_search", "fetch_webpage", "web_fetch",
]);
const SOURCE_PRODUCING_TOOLS_RESULT = new Set([
  "file_read", "file_edit", "file_multi_edit", "file_write",
  "web_search", "fetch_webpage", "web_fetch",
]);

const TRACKING_PARAM_RE = /^(?:utm(?:_.*)?|fbclid|gclid|dclid|msclkid|mc_cid|mc_eid|igshid|ref_src)$/i;

// Drop URL tracking params and plain anchors, normalize path slashes, and
// expand `~/` so equivalent citations match. Identifying query params and
// hash routes (`?ItemID=`, Gmail `#all/<id>`) stay verbatim: they are
// case-sensitive and distinguish message permalinks.
export function normalizeSource(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  if (/^https?:\/\//i.test(trimmed)) {
    try {
      const u = new URL(trimmed);
      const base = `${u.protocol}//${u.host}${u.pathname}`.replace(/\/+$/, "").toLowerCase();
      const params = [...u.searchParams]
        .filter(([key]) => !TRACKING_PARAM_RE.test(key))
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
      const query = params.length > 0 ? `?${new URLSearchParams(params).toString()}` : "";
      const hashRoute = u.hash.includes("/") ? u.hash : "";
      return base + query + hashRoute;
    } catch {
      return trimmed.toLowerCase();
    }
  }
  let normalized = trimmed.replace(/\\/g, "/");
  if (normalized.startsWith("~/") || normalized === "~") {
    try {
      const home = os.homedir().replace(/\\/g, "/");
      normalized = normalized === "~" ? home : home + normalized.slice(1);
    } catch { /* fall through */ }
  }
  return normalized.replace(/\/+$/, "").toLowerCase();
}

/** Normalized URLs and paths from tool call arguments and result payloads. */
export function extractSourcesFromEvents(events: readonly PersistedToolEvent[]): Set<string> {
  const out = new Set<string>();
  for (const ev of events) {
    const allow = ev.phase === "call"
      ? SOURCE_PRODUCING_TOOLS_CALL
      : SOURCE_PRODUCING_TOOLS_RESULT;
    if (!allow.has(ev.name)) continue;
    collectStringsFromPayload(ev.payload, out);
  }
  return out;
}

/**
 * Unique numeric markers (`[1]`, `[12]`) in first-seen order; the lookbehind
 * skips markdown reference-link tails like `[label][1]`.
 */
export function extractCitedMarkers(text: string): number[] {
  if (!text) return [];
  const out = new Set<number>();
  const re = /(?<!\])\[(\d+)\]/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    const n = parseInt(m[1], 10);
    if (Number.isFinite(n) && n > 0) out.add(n);
  }
  return Array.from(out);
}

/**
 * Normalized inline link destinations (`[label](href)`): the inline-link
 * counterpart to `extractCitedMarkers`, since inline links are the primary
 * citation format.
 */
export function extractInlineLinkHrefs(text: string): Set<string> {
  const out = new Set<string>();
  if (!text) return out;
  const re = /\]\(([^)\s]+)\)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    const normalized = normalizeSource(m[1]);
    if (normalized) out.add(normalized);
  }
  return out;
}

/**
 * The most recent `max` visited sources (insertion order is chronological),
 * numbered 1..N; older sources matter less on long threads.
 */
export function buildSourceManifest(
  visited: ReadonlySet<string>,
  max: number,
): SourceManifestEntry[] {
  if (max <= 0 || visited.size === 0) return [];
  const all = Array.from(visited);
  const tail = all.slice(-max);
  return tail.map((href, i) => ({
    n: i + 1,
    label: labelForSource(href),
    href,
  }));
}

function labelForSource(href: string): string {
  if (href.startsWith("http://") || href.startsWith("https://")) {
    try {
      const u = new URL(href);
      const path = u.pathname.replace(/\/$/, "");
      return `${u.hostname}${path}`;
    } catch { return href; }
  }
  return href;
}

/**
 * The `max` most recent memory items as citable entries. Sensitive
 * namespaces are skipped: exposing them would defeat at-rest encryption
 * (ADR-0005).
 */
export function extractMemorySources(max: number): SourceManifestEntry[] {
  if (max <= 0) return [];
  const items = listMemory(undefined, undefined, max);
  return items
    .filter((m) => !isSensitiveMemoryNamespace(m.namespace))
    .map((m, i) => ({
      n: i + 1,
      label: `Memory: ${m.namespace}/${m.key}`,
      href: `memory://${m.namespace}/${m.key}`,
    }));
}

/**
 * One manifest numbered tools, delegates, then memory, each bucket capped by
 * the caller. Tool and delegate sources are this turn's only: older ones
 * belong to their own reply's panel. Memory is opt-in (cap 0 by default).
 */
export function buildCombinedManifest(
  freshEvents: readonly PersistedToolEvent[],
  thread_id: string,
  caps: { tools: number; memory?: number; delegates?: number },
): SourceManifestEntry[] {
  const toolsSet = extractSourcesFromEvents(freshEvents);
  const tools = buildSourceManifest(toolsSet, caps.tools);
  // One entry per successful delegation this turn.
  const delegates: SourceManifestEntry[] = [];
  if ((caps.delegates ?? 0) > 0) {
    for (const ev of freshEvents) {
      if (ev.name !== "delegate_to_agent" || ev.phase !== "result") continue;
      let payload: unknown = ev.payload;
      if (typeof payload === "string") {
        try { payload = JSON.parse(payload); } catch { /* keep raw */ }
      }
      const p = (payload && typeof payload === "object") ? payload as Record<string, unknown> : null;
      if (!p || p.ok === false) continue;
      const agent = typeof p.agent_name === "string" ? p.agent_name : "delegate";
      const childThread = typeof p.thread_id === "string" ? p.thread_id : "";
      delegates.push({
        n: 0,
        label: `${agent} replied`,
        href: childThread ? `?tab=threads&thread=${childThread}` : "#",
      });
      if (delegates.length >= (caps.delegates ?? 0)) break;
    }
  }
  const memory = (caps.memory ?? 0) > 0 ? extractMemorySources(caps.memory!) : [];
  void thread_id; // currently unused; reserved for future per-thread filters
  const merged = [...tools, ...delegates, ...memory];
  return merged.map((e, i) => ({ ...e, n: i + 1 }));
}

/**
 * Optional trailing ```jarela-references` block: a JSON array of
 * `{label, href}` stripped from the body and merged into the manifest.
 * Models handle a structured side-channel more reliably than per-claim
 * markers. A malformed block is ignored.
 */
const DECLARED_REFS_FENCE_RE = /\n*```jarela-references\s*\n([\s\S]*?)\n```[\s\n]*$/;

export interface DeclaredReference {
  label: string;
  href: string;
}

export function extractDeclaredReferences(
  text: string,
): { body: string; refs: DeclaredReference[] } {
  const m = DECLARED_REFS_FENCE_RE.exec(text);
  if (!m) return { body: text, refs: [] };
  let parsed: unknown;
  try {
    parsed = JSON.parse(m[1]);
  } catch {
    // Keep the body untouched so no content is silently dropped.
    return { body: text, refs: [] };
  }
  if (!Array.isArray(parsed)) return { body: text, refs: [] };
  const refs: DeclaredReference[] = [];
  for (const item of parsed) {
    if (!item || typeof item !== "object") continue;
    const obj = item as Record<string, unknown>;
    const label = typeof obj.label === "string" ? obj.label.trim() : "";
    const href = typeof obj.href === "string" ? obj.href.trim() : "";
    if (label && href) refs.push({ label, href });
  }
  const body = text.slice(0, m.index).trimEnd();
  return { body, refs };
}

/** Append declared refs not already present (by normalized href), renumbered. */
export function mergeDeclaredReferences(
  manifest: readonly SourceManifestEntry[],
  declared: readonly DeclaredReference[],
): SourceManifestEntry[] {
  if (declared.length === 0) return [...manifest];
  const seen = new Set(manifest.map((e) => normalizeSource(e.href)));
  const merged = [...manifest];
  for (const d of declared) {
    const key = normalizeSource(d.href);
    if (key && seen.has(key)) continue;
    seen.add(key);
    merged.push({ n: 0, label: d.label, href: d.href });
  }
  return merged.map((e, i) => ({ ...e, n: i + 1 }));
}

/** Tolerant checker-output parser (`marker` and legacy `link`); null on mismatch. */
export function parseCitationVerdict(text: string): CitationClaim[] | null {
  if (!text) return null;
  const stripped = text.replace(/```(?:json)?\s*/gi, "").replace(/```/g, "").trim();
  const parsed = findClaimsObject(stripped);
  if (!parsed) return null;
  const claimsRaw = parsed.claims;
  if (!Array.isArray(claimsRaw)) return null;
  const claims: CitationClaim[] = [];
  for (const item of claimsRaw) {
    if (!item || typeof item !== "object") continue;
    const r = item as Record<string, unknown>;
    const text = typeof r.text === "string" ? r.text.slice(0, 200) : "";
    if (!text) continue;
    const markerRaw = r.marker;
    const marker = typeof markerRaw === "number" && Number.isFinite(markerRaw) && markerRaw > 0
      ? Math.floor(markerRaw)
      : null;
    const link = typeof r.link === "string" && r.link.trim() ? r.link.trim() : null;
    const verified = r.verified === true;
    const reason = typeof r.reason === "string" ? r.reason.slice(0, 200) : "";
    const impactRaw = typeof r.impact === "string" ? r.impact.toLowerCase() : "";
    const impact: CitationClaim["impact"] =
      impactRaw === "high" ? "high" : impactRaw === "low" ? "low" : "med";
    claims.push({ text, marker, link, verified, reason, impact });
  }
  return claims;
}

// Models often wrap the verdict in prose that itself contains braces, so a
// single greedy `{...}` match can start or end in the wrong place. Try each
// `{` as a start and parse the balanced object it opens (string-aware).
function findClaimsObject(text: string): { claims?: unknown } | null {
  for (let start = text.indexOf("{"); start !== -1; start = text.indexOf("{", start + 1)) {
    const end = balancedObjectEnd(text, start);
    if (end === -1) continue;
    const candidate = text.slice(start, end + 1);
    if (!candidate.includes('"claims"')) continue;
    try {
      const parsed: unknown = JSON.parse(candidate);
      if (parsed && typeof parsed === "object" && "claims" in parsed) return parsed as { claims?: unknown };
    } catch { /* try the next opening brace */ }
  }
  return null;
}

function balancedObjectEnd(text: string, start: number): number {
  let depth = 0;
  let inString = false;
  for (let i = start; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      if (ch === "\\") i++;
      else if (ch === '"') inString = false;
    } else if (ch === '"') {
      inString = true;
    } else if (ch === "{") {
      depth++;
    } else if (ch === "}") {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function collectStringsFromPayload(payload: unknown, out: Set<string>): void {
  if (!payload) return;
  if (typeof payload === "string") {
    const n = normalizeSource(payload);
    if (looksLikeSource(n)) out.add(n);
    return;
  }
  if (Array.isArray(payload)) {
    for (const item of payload) collectStringsFromPayload(item, out);
    return;
  }
  if (typeof payload === "object") {
    for (const v of Object.values(payload as Record<string, unknown>)) {
      collectStringsFromPayload(v, out);
    }
  }
}

function looksLikeSource(s: string): boolean {
  if (!s) return false;
  // Over-long, whitespace-bearing, or JSON-like strings are payload dumps.
  if (s.length > 2048) return false;
  if (/[\s"'`<>{}]/.test(s)) return false;
  if (s.startsWith("{") || s.startsWith("[")) return false;
  // Asset URLs (fetch_webpage surfaces every <img src>) are not content sources.
  const assetExt = /\.(?:png|jpe?g|gif|webp|avif|svg|ico|bmp|tiff?|woff2?|ttf|otf|eot|css|js|mjs|map|mp4|webm|mov|m4v|avi|mkv|mp3|wav|ogg|m4a|flac|zip|tar|gz|rar|7z|pdf|epub)(?:\?|#|$)/i;
  if (assetExt.test(s)) return false;
  // Extensionless image-CDN URLs encode transforms in their path segments.
  if (/\/(?:resize|crop|strip|quality|fit|format|trim|rotate|scale|smart|w_\d+|h_\d+|c_fill|q_\d+)\//i.test(s)) return false;
  if (s.startsWith("http://") || s.startsWith("https://")) return true;
  // Paths need a separator and a file extension: directories and sentence
  // fragments are not citable.
  if (s.startsWith("memory://")) return true;
  const hasFileExt = /\.[a-z0-9]{1,8}$/i.test(s);
  if (s.startsWith("file://")) return hasFileExt;
  if (/^[a-z]:[\\/]/i.test(s)) return hasFileExt;            // C:/ or C:\
  if (s.startsWith("/") || s.startsWith("./") || s.startsWith("../") || s.startsWith("~/")) {
    return hasFileExt;
  }
  // Plain relative path: must contain `/` AND have a file extension.
  return /\//.test(s) && hasFileExt;
}
