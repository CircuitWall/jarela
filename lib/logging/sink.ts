// In-process log capture (ADR-0058). Patches console.{log,info,warn,error} so
// every line is also pushed onto a bounded in-memory ring and broadcast to
// subscribers (the live SSE endpoint). Terminal output is preserved verbatim;
// the panel is purely additive. Late subscribers replay the ring first.
//
// SECURITY NOTE: log lines often contain provider error bodies with credential
// material, so each line is run through a best-effort redaction pass before it
// is stored or broadcast. Terminal output stays unredacted, and the SSE
// endpoint is loopback-gated like the rest of the API.

import { getConfig } from "@/lib/env/config";

export type LogLevel = "log" | "info" | "warn" | "error";

// "log" is treated as info-tier when filtering — Node's console.log writes
// to stdout, same severity as console.info.
const LEVEL_RANK: Record<LogLevel, number> = { log: 1, info: 1, warn: 2, error: 3 };
const CONFIG_LEVEL_RANK = { debug: 0, info: 1, warn: 2, error: 3 } as const;

export interface LogEntry {
  /** Monotonic per-process sequence; lets the SSE consumer dedupe across reconnects. */
  seq: number;
  ts: number;
  level: LogLevel;
  text: string;
}

type Subscriber = (entry: LogEntry) => void;

// JARELA_LOGS_RING_SIZE / JARELA_LOG_LEVEL override these. Read at first
// pushEntry, then memoised — the ring grows up to this cap and changes
// require restart (the splice() math closes over the cap value).
let _ringCap: number | null = null;
function ringCapacity(): number {
  if (_ringCap === null) _ringCap = getConfig().logsRingSize;
  return _ringCap;
}
function passesLogLevel(level: LogLevel): boolean {
  const min = CONFIG_LEVEL_RANK[getConfig().logLevel];
  return LEVEL_RANK[level] >= min;
}

// Shared state lives on globalThis: Next.js bundles routes separately, and
// without this the /api/v1/logs route bundle would see an empty ring while
// another module instance owns the console patch.
const STATE_KEY: unique symbol = Symbol.for("@jarela/log-sink-state");
interface SinkState {
  ring: LogEntry[];
  subscribers: Set<Subscriber>;
  nextSeq: number;
}
type GlobalWithSink = typeof globalThis & { [STATE_KEY]?: SinkState };
function sinkState(): SinkState {
  const g = globalThis as GlobalWithSink;
  if (!g[STATE_KEY]) {
    g[STATE_KEY] = { ring: [], subscribers: new Set<Subscriber>(), nextSeq: 1 };
  }
  return g[STATE_KEY]!;
}

const PATCH_MARK: unique symbol = Symbol.for("@jarela/console-patched");
type PatchedConsole = Console & { [PATCH_MARK]?: true };

const REDACTION_PATTERNS: Array<[RegExp, string]> = [
  // Authorization / Proxy-Authorization header values.
  [/(authorization\s*[:=]\s*(?:bearer|basic)\s+)\S+/gi, "$1[redacted]"],
  // api_key / apikey / api-key in url query strings or JSON-ish text.
  [/(api[_-]?key["'\s:=]+)([A-Za-z0-9._-]{8,})/gi, "$1[redacted]"],
  // OpenAI / Anthropic / GitHub style tokens. Conservative — don't redact
  // tokens shorter than 16 chars (false-positive on agent IDs etc.).
  [/\bsk-[A-Za-z0-9_-]{20,}\b/g, "[redacted-key]"],
  [/\bghp_[A-Za-z0-9_-]{20,}\b/g, "[redacted-token]"],
  [/\bgho_[A-Za-z0-9_-]{20,}\b/g, "[redacted-token]"],
  // Atlassian-style JWT-ish values in URL.
  [/(token\s*[:=]\s*)[A-Za-z0-9._-]{20,}/g, "$1[redacted]"],
  // PIN-like 6-digit values in JSON bodies posted to /api/v1/security/*
  // (ADR-0063). The keys are `pin`, `newPin`, `currentPin`.
  [/("(?:pin|newPin|currentPin)"\s*:\s*")\d{6}(")/gi, "$1[redacted]$2"],
];

function redact(line: string): string {
  let out = line;
  for (const [re, replacement] of REDACTION_PATTERNS) {
    out = out.replace(re, replacement);
  }
  return out;
}

function formatArg(a: unknown): string {
  if (a instanceof Error) return a.stack ?? a.message;
  if (typeof a === "string") return a;
  try {
    return JSON.stringify(a);
  } catch {
    return String(a);
  }
}

function pushEntry(level: LogLevel, args: unknown[]): void {
  // Filter by configured level — terminal output is never filtered (the
  // patched console wrapper invoked the original BEFORE this), so this only
  // gates what lands in the in-app Logs panel + SSE feed.
  if (!passesLogLevel(level)) return;
  // Match Node's util.format-ish behaviour: stringify each arg and join with
  // spaces. Errors flatten to .stack when present.
  const text = redact(args.map(formatArg).join(" "));
  const s = sinkState();
  const entry: LogEntry = { seq: s.nextSeq, ts: Date.now(), level, text };
  s.nextSeq += 1;
  s.ring.push(entry);
  const cap = ringCapacity();
  if (s.ring.length > cap) s.ring.splice(0, s.ring.length - cap);
  for (const sub of s.subscribers) {
    try { sub(entry); } catch { /* subscriber errored — ignore */ }
  }
}

/**
 * Patch console.{log,info,warn,error} once (idempotent via a global Symbol).
 * Patched methods call the originals first, then push to the ring; throws in
 * the ring path are swallowed so a logging bug can't crash the console.
 */
export function installConsolePatch(): void {
  const c = console as PatchedConsole;
  if (c[PATCH_MARK]) return;

  const levels: LogLevel[] = ["log", "info", "warn", "error"];
  for (const level of levels) {
    const original = c[level].bind(console);
    c[level] = (...args: unknown[]) => {
      original(...args);
      try { pushEntry(level, args); } catch { /* logging bug — drop it */ }
    };
  }
  c[PATCH_MARK] = true;
}

/**
 * Subscribe to live log entries; returns an unsubscribe function. Subscribers
 * do NOT receive the historical ring — call `recentEntries()` first.
 */
export function subscribe(fn: Subscriber): () => void {
  const s = sinkState();
  s.subscribers.add(fn);
  return () => { s.subscribers.delete(fn); };
}

/** Most recent N entries (most-recent-first ordering optional via reverse). */
export function recentEntries(limit?: number): LogEntry[] {
  const s = sinkState();
  if (!limit || limit >= s.ring.length) return s.ring.slice();
  return s.ring.slice(-limit);
}

/** Test-only: clear ring + subscriber set + reset seq + ring-cap memo. */
export function _resetLogSink(): void {
  const s = sinkState();
  s.ring.length = 0;
  s.subscribers.clear();
  s.nextSeq = 1;
  _ringCap = null;
}
