// In-process log capture (ADR-0058).

import { getConfig } from "@/lib/env/config";

export type LogLevel = "log" | "info" | "warn" | "error";

const LEVEL_RANK: Record<LogLevel, number> = { log: 1, info: 1, warn: 2, error: 3 };
const CONFIG_LEVEL_RANK = { debug: 0, info: 1, warn: 2, error: 3 } as const;

export interface LogEntry {
  seq: number;
  ts: number;
  level: LogLevel;
  text: string;
}

type Subscriber = (entry: LogEntry) => void;

let _ringCap: number | null = null;
function ringCapacity(): number {
  if (_ringCap === null) _ringCap = getConfig().logsRingSize;
  return _ringCap;
}
function passesLogLevel(level: LogLevel): boolean {
  const min = CONFIG_LEVEL_RANK[getConfig().logLevel];
  return LEVEL_RANK[level] >= min;
}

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
  [/(authorization\s*[:=]\s*(?:bearer|basic)\s+)\S+/gi, "$1[redacted]"],
  [/(api[_-]?key["'\s:=]+)([A-Za-z0-9._-]{8,})/gi, "$1[redacted]"],
  [/\bsk-[A-Za-z0-9_-]{20,}\b/g, "[redacted-key]"],
  [/\bghp_[A-Za-z0-9_-]{20,}\b/g, "[redacted-token]"],
  [/\bgho_[A-Za-z0-9_-]{20,}\b/g, "[redacted-token]"],
  [/(token\s*[:=]\s*)[A-Za-z0-9._-]{20,}/g, "$1[redacted]"],
  // PIN fields (ADR-0063).
  [/("(?:pin|newPin|currentPin)"\s*:\s*")\d{6}(")/gi, "$1[redacted]$2"],
];

function redact(line: string): string {
  let out = line;
  for (const [re, replacement] of REDACTION_PATTERNS) {
    out = out.replace(re, replacement);
  }
  return out;
}

const MAX_NESTED_ERROR_CAUSE_DEPTH = 8;

function nestedErrorToPlain(
  err: Error,
  stack: Set<Error>,
  depth: number,
): Record<string, unknown> {
  if (stack.has(err)) return { name: err.name, message: "[Circular cause]" };
  if (depth > MAX_NESTED_ERROR_CAUSE_DEPTH) {
    return { name: err.name, message: "[cause chain truncated]" };
  }
  stack.add(err);
  try {
    const shape = err as Error & { code?: unknown; status?: unknown; cause?: unknown };
    const out: Record<string, unknown> = { name: err.name, message: err.message };
    if (shape.code !== undefined) out.code = shape.code;
    if (shape.status !== undefined) out.status = shape.status;
    if (err.stack) out.stack = err.stack;
    if (shape.cause !== undefined) {
      out.cause =
        shape.cause instanceof Error
          ? nestedErrorToPlain(shape.cause, stack, depth + 1)
          : shape.cause;
    }
    return out;
  } finally {
    stack.delete(err);
  }
}

function nestedErrorReplacer(_key: string, value: unknown): unknown {
  return value instanceof Error ? nestedErrorToPlain(value, new Set<Error>(), 0) : value;
}

function formatArg(a: unknown): string {
  if (a instanceof Error) return a.stack ?? a.message;
  if (typeof a === "string") return a;
  try {
    return JSON.stringify(a, nestedErrorReplacer) ?? "";
  } catch {
    try {
      return String(a);
    } catch {
      return "[unserializable]";
    }
  }
}

function pushEntry(level: LogLevel, args: unknown[]): void {
  if (!passesLogLevel(level)) return;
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

export function subscribe(fn: Subscriber): () => void {
  const s = sinkState();
  s.subscribers.add(fn);
  return () => { s.subscribers.delete(fn); };
}

export function recentEntries(limit?: number): LogEntry[] {
  const s = sinkState();
  if (!limit || limit >= s.ring.length) return s.ring.slice();
  return s.ring.slice(-limit);
}

export function _resetLogSink(): void {
  const s = sinkState();
  s.ring.length = 0;
  s.subscribers.clear();
  s.nextSeq = 1;
  _ringCap = null;
}
