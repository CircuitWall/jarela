// Structured diagnostic records for server-side failures.
// Records are bounded and serialized as one JSON line through the existing
// console capture (sink.ts), so terminal output, the ring, redaction, and
// subscribers all observe the same diagnostic.

export interface DiagnosticInput {
  level?: "info" | "warn" | "error";
  component: string;
  event: string;
  error?: unknown;
  code?: string;
  status?: number;
  request_id?: string;
  context?: Record<string, unknown>;
}

export interface SerializedDiagnosticError {
  name: string;
  message: string;
  code?: string | number;
  status?: number;
  stack?: string;
  cause?: SerializedDiagnosticError | string;
}

type DiagnosticLevel = "info" | "warn" | "error";

const DEFAULT_LEVEL: DiagnosticLevel = "error";
const TRUNCATION_SUFFIX = "...[truncated]";

const MAX_NAME_LENGTH = 120;
const MAX_MESSAGE_LENGTH = 1_000;
const MAX_STACK_LENGTH = 3_000;
const MAX_CODE_LENGTH = 120;
const MAX_CAUSE_STRING_LENGTH = 600;
const MAX_CAUSE_DEPTH = 4;

const MAX_COMPONENT_LENGTH = 120;
const MAX_EVENT_LENGTH = 120;
const REQUEST_ID_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/;

const MAX_CONTEXT_STRING_LENGTH = 400;
const MAX_CONTEXT_DEPTH = 3;
const MAX_CONTEXT_KEYS = 20;
const MAX_CONTEXT_ARRAY_ITEMS = 20;
const MAX_CONTEXT_KEY_LENGTH = 80;
const MAX_CONTEXT_TOTAL_CHARS = 2_500;
const MAX_CONTEXT_TOTAL_ITEMS = 60;

const RESERVED_FIELDS = new Set([
  "level",
  "component",
  "event",
  "code",
  "status",
  "request_id",
  "error",
]);

function boundString(value: string, max: number): string {
  if (value.length <= max) return value;
  if (max <= TRUNCATION_SUFFIX.length) return value.slice(0, Math.max(0, max));
  return `${value.slice(0, max - TRUNCATION_SUFFIX.length)}${TRUNCATION_SUFFIX}`;
}

function readProperty(source: unknown, key: string): unknown {
  if (source === null || (typeof source !== "object" && typeof source !== "function")) {
    return undefined;
  }
  try {
    return (source as Record<string, unknown>)[key];
  } catch {
    return undefined;
  }
}

function primitiveToString(value: unknown): string {
  if (typeof value === "string") return value;
  if (typeof value === "bigint") return value.toString();
  if (typeof value === "symbol") {
    try {
      return value.toString();
    } catch {
      return "Symbol";
    }
  }
  if (typeof value === "function") {
    try {
      return `[Function ${value.name || "anonymous"}]`;
    } catch {
      return "[Function]";
    }
  }
  if (value === null) return "null";
  if (value === undefined) return "undefined";
  try {
    return String(value);
  } catch {
    return "[unserializable]";
  }
}

function isErrorValue(value: unknown): boolean {
  if (value instanceof Error) return true;
  if (value === null || typeof value !== "object") return false;
  try {
    if (Object.prototype.toString.call(value) === "[object Error]") return true;
  } catch {
    return false;
  }
  const stack = readProperty(value, "stack");
  const message = readProperty(value, "message");
  return typeof stack === "string" && stack.length > 0 && typeof message === "string";
}

function errorJsonRecord(err: Error, seen: Set<object>, depth: number): Record<string, unknown> {
  if (seen.has(err)) return { name: "Error", message: "[Circular cause]" };
  if (depth > MAX_CAUSE_DEPTH) return { name: "Error", message: "[cause chain truncated]" };
  seen.add(err);
  try {
    const rawName = readProperty(err, "name");
    const rawMessage = readProperty(err, "message");
    const rawCode = readProperty(err, "code");
    const rawStatus = readProperty(err, "status");
    const rawStack = readProperty(err, "stack");
    const rawCause = readProperty(err, "cause");
    const out: Record<string, unknown> = {
      name:
        typeof rawName === "string" && rawName.trim()
          ? boundString(rawName.trim(), MAX_NAME_LENGTH)
          : "Error",
      message:
        typeof rawMessage === "string"
          ? boundString(rawMessage, MAX_MESSAGE_LENGTH)
          : primitiveToString(rawMessage),
    };
    if (typeof rawCode === "string" && rawCode.trim()) {
      out.code = boundString(rawCode.trim(), MAX_CODE_LENGTH);
    } else if (typeof rawCode === "number" && Number.isFinite(rawCode)) {
      out.code = rawCode;
    }
    if (typeof rawStatus === "number" && Number.isFinite(rawStatus)) out.status = rawStatus;
    if (typeof rawStack === "string" && rawStack) {
      out.stack = boundString(rawStack, MAX_STACK_LENGTH);
    }
    if (rawCause !== undefined) {
      if (rawCause instanceof Error) {
        out.cause = errorJsonRecord(rawCause, seen, depth + 1);
      } else if (typeof rawCause === "string") {
        out.cause = boundString(rawCause, MAX_CAUSE_STRING_LENGTH);
      } else if (rawCause !== null && typeof rawCause === "object") {
        out.cause = rawCause;
      } else {
        out.cause = boundString(primitiveToString(rawCause), MAX_CAUSE_STRING_LENGTH);
      }
    }
    return out;
  } finally {
    seen.delete(err);
  }
}

function boundedJson(value: unknown, maxLength: number): string {
  const seen = new WeakSet<object>();
  try {
    const json = JSON.stringify(value, (_key: string, raw: unknown): unknown => {
      if (typeof raw === "bigint") return boundString(raw.toString(), MAX_CAUSE_STRING_LENGTH);
      if (typeof raw === "string") return boundString(raw, MAX_CAUSE_STRING_LENGTH);
      if (raw instanceof Error) {
        if (seen.has(raw)) return "[Circular]";
        seen.add(raw);
        return errorJsonRecord(raw, new Set<object>(), 0);
      }
      if (raw !== null && typeof raw === "object") {
        if (seen.has(raw)) return "[Circular]";
        seen.add(raw);
      }
      return raw;
    });
    if (typeof json === "string") return boundString(json, maxLength);
  } catch {
    // Fall through to the bounded String fallback below.
  }
  try {
    return boundString(String(value), maxLength);
  } catch {
    return "[unserializable]";
  }
}

function serializeErrorValue(
  value: object,
  depth: number,
  seen: Set<object>,
): SerializedDiagnosticError {
  if (seen.has(value)) return { name: "Error", message: "[Circular]" };
  seen.add(value);
  try {
    const errorLike = isErrorValue(value);
    const rawName = readProperty(value, "name");
    const rawMessage = readProperty(value, "message");
    const rawCode = readProperty(value, "code");
    const rawStatus = readProperty(value, "status");
    const rawStack = readProperty(value, "stack");
    const rawCause = readProperty(value, "cause");

    const name =
      typeof rawName === "string" && rawName.trim()
        ? boundString(rawName.trim(), MAX_NAME_LENGTH)
        : errorLike
          ? "Error"
          : "NonError";

    let message: string;
    if (typeof rawMessage === "string") {
      message = boundString(rawMessage, MAX_MESSAGE_LENGTH);
    } else if (rawMessage === undefined || rawMessage === null) {
      message = errorLike ? "" : boundedJson(value, MAX_MESSAGE_LENGTH);
    } else {
      message = boundedJson(rawMessage, MAX_MESSAGE_LENGTH);
    }

    const out: SerializedDiagnosticError = { name, message };

    if (typeof rawCode === "string") {
      const trimmed = rawCode.trim();
      if (trimmed) out.code = boundString(trimmed, MAX_CODE_LENGTH);
    } else if (typeof rawCode === "number" && Number.isFinite(rawCode)) {
      out.code = rawCode;
    }
    if (typeof rawStatus === "number" && Number.isFinite(rawStatus)) out.status = rawStatus;
    if (typeof rawStack === "string" && rawStack) {
      out.stack = boundString(rawStack, MAX_STACK_LENGTH);
    }

    if (rawCause !== undefined) {
      if (rawCause !== null && typeof rawCause === "object") {
        const causeObject = rawCause as object;
        if (causeObject === value || seen.has(causeObject)) {
          out.cause = "[Circular cause]";
        } else if (depth >= MAX_CAUSE_DEPTH) {
          out.cause = "[cause chain truncated]";
        } else if (isErrorValue(causeObject)) {
          out.cause = serializeErrorValue(causeObject, depth + 1, seen);
        } else {
          out.cause = boundedJson(causeObject, MAX_CAUSE_STRING_LENGTH);
        }
      } else if (depth >= MAX_CAUSE_DEPTH) {
        out.cause = "[cause chain truncated]";
      } else if (typeof rawCause === "string") {
        out.cause = boundString(rawCause, MAX_CAUSE_STRING_LENGTH);
      } else {
        out.cause = boundString(
          primitiveToString(rawCause),
          MAX_CAUSE_STRING_LENGTH,
        );
      }
    }

    return out;
  } catch {
    return { name: "Error", message: "[Unable to serialize error]" };
  } finally {
    seen.delete(value);
  }
}

export function serializeError(error: unknown): SerializedDiagnosticError {
  try {
    if (error === null) return { name: "NonError", message: "null" };
    if (error === undefined) return { name: "NonError", message: "undefined" };
    if (typeof error === "string") {
      return { name: "NonError", message: boundString(error, MAX_MESSAGE_LENGTH) };
    }
    if (typeof error === "object") {
      return serializeErrorValue(error, 0, new Set<object>());
    }
    return {
      name: "NonError",
      message: boundString(primitiveToString(error), MAX_MESSAGE_LENGTH),
    };
  } catch {
    return { name: "Error", message: "Unable to serialize error" };
  }
}

interface ContextBudget {
  chars: number;
  items: number;
}

function clipContextString(value: string, budget: ContextBudget): string {
  if (budget.chars <= 0) return "";
  const allowed = Math.min(MAX_CONTEXT_STRING_LENGTH, budget.chars);
  let out: string;
  if (value.length <= allowed) out = value;
  else if (allowed <= TRUNCATION_SUFFIX.length) out = value.slice(0, Math.max(0, allowed));
  else out = `${value.slice(0, allowed - TRUNCATION_SUFFIX.length)}${TRUNCATION_SUFFIX}`;
  budget.chars = Math.max(0, budget.chars - out.length);
  return out;
}

function safeLength(value: unknown): number {
  try {
    const length = (value as { length?: unknown }).length;
    return typeof length === "number" && Number.isFinite(length) && length > 0
      ? Math.floor(length)
      : 0;
  } catch {
    return 0;
  }
}

function sanitizeContextValue(
  value: unknown,
  depth: number,
  seen: Set<object>,
  budget: ContextBudget,
): unknown {
  if (typeof value === "string") return clipContextString(value, budget);
  if (typeof value === "number") {
    budget.chars = Math.max(0, budget.chars - 8);
    return Number.isFinite(value) ? value : String(value);
  }
  if (typeof value === "boolean" || value === null) {
    budget.chars = Math.max(0, budget.chars - 4);
    return value;
  }
  if (value === undefined) return undefined;
  if (typeof value === "bigint") return clipContextString(value.toString(), budget);
  if (typeof value === "symbol" || typeof value === "function") {
    return clipContextString(primitiveToString(value), budget);
  }

  const objectValue = value as object;
  if (isErrorValue(objectValue)) return serializeError(objectValue);
  if (seen.has(objectValue)) return "[Circular]";
  if (depth >= MAX_CONTEXT_DEPTH) {
    return Array.isArray(objectValue) ? `[Array(${safeLength(objectValue)})]` : "[Object]";
  }
  if (budget.items <= 0) return "[truncated]";

  seen.add(objectValue);
  try {
    if (Array.isArray(objectValue)) {
      return sanitizeContextArray(objectValue, depth, seen, budget);
    }
    return sanitizeContextObject(objectValue, depth, seen, budget);
  } finally {
    seen.delete(objectValue);
  }
}

function sanitizeContextArray(
  value: unknown[],
  depth: number,
  seen: Set<object>,
  budget: ContextBudget,
): unknown[] {
  const items: unknown[] = [];
  const length = safeLength(value);
  const limit = Math.min(length, MAX_CONTEXT_ARRAY_ITEMS);
  let truncated = length > limit;
  for (let index = 0; index < limit; index += 1) {
    if (budget.items <= 0) {
      truncated = true;
      break;
    }
    budget.items -= 1;
    let raw: unknown;
    try {
      raw = value[index];
    } catch {
      raw = "[unreadable]";
    }
    const sanitized = sanitizeContextValue(raw, depth + 1, seen, budget);
    items.push(sanitized === undefined ? null : sanitized);
  }
  if (truncated) items.push("[truncated]");
  return items;
}

function sanitizeContextObject(
  value: object,
  depth: number,
  seen: Set<object>,
  budget: ContextBudget,
): Record<string, unknown> | string {
  let keys: string[];
  try {
    keys = Object.keys(value);
  } catch {
    return "[unreadable]";
  }
  const out: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
  const limit = Math.min(keys.length, MAX_CONTEXT_KEYS);
  for (let index = 0; index < limit; index += 1) {
    if (budget.items <= 0 || budget.chars <= 0) break;
    const key = keys[index]!;
    if (key === "__proto__" || key.length > MAX_CONTEXT_KEY_LENGTH) continue;
    let raw: unknown;
    try {
      raw = (value as Record<string, unknown>)[key];
    } catch {
      raw = "[unreadable]";
    }
    if (raw === undefined) continue;
    const cost = key.length + 4;
    if (budget.chars < cost) break;
    budget.items -= 1;
    budget.chars -= cost;
    const sanitized = sanitizeContextValue(raw, depth + 1, seen, budget);
    if (sanitized !== undefined) out[key] = sanitized;
  }
  return out;
}

function appendContextFields(record: Record<string, unknown>, context: unknown): void {
  if (context === null || typeof context !== "object" || Array.isArray(context)) return;
  let keys: string[];
  try {
    keys = Object.keys(context);
  } catch {
    return;
  }
  const seen = new Set<object>();
  const budget: ContextBudget = {
    chars: MAX_CONTEXT_TOTAL_CHARS,
    items: MAX_CONTEXT_TOTAL_ITEMS,
  };
  const limit = Math.min(keys.length, MAX_CONTEXT_KEYS);
  for (let index = 0; index < limit; index += 1) {
    if (budget.items <= 0 || budget.chars <= 0) break;
    const key = keys[index]!;
    if (RESERVED_FIELDS.has(key) || key === "__proto__" || key.length > MAX_CONTEXT_KEY_LENGTH) {
      continue;
    }
    let raw: unknown;
    try {
      raw = (context as Record<string, unknown>)[key];
    } catch {
      raw = "[unreadable]";
    }
    if (raw === undefined) continue;
    const cost = key.length + 4;
    if (budget.chars < cost) break;
    budget.items -= 1;
    budget.chars -= cost;
    const sanitized = sanitizeContextValue(raw, 0, seen, budget);
    if (sanitized !== undefined) record[key] = sanitized;
  }
}

function normalizeLevel(value: unknown): DiagnosticLevel {
  return value === "info" || value === "warn" || value === "error" ? value : DEFAULT_LEVEL;
}

function sanitizeLabel(value: unknown, fallback: string, maxLength: number): string {
  if (typeof value !== "string") return fallback;
  const cleaned = value.trim().replace(/[\s\u0000-\u001f\u007f]+/g, "_");
  return cleaned ? boundString(cleaned, maxLength) : fallback;
}

function sanitizeCode(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const cleaned = value.trim().replace(/[\u0000-\u001f\u007f]+/g, "_");
  return cleaned ? boundString(cleaned, MAX_CODE_LENGTH) : undefined;
}

function sanitizeStatus(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function sanitizeRequestId(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return REQUEST_ID_PATTERN.test(trimmed) ? trimmed : undefined;
}

function stringifyDiagnosticRecord(
  record: Record<string, unknown>,
  fallback: { level: DiagnosticLevel; component: string; event: string },
): string {
  try {
    const json = JSON.stringify(record);
    if (typeof json === "string" && json.length > 0) return json;
  } catch {
    // Fall through to a minimal record.
  }
  try {
    return JSON.stringify({
      component: fallback.component,
      event: fallback.event,
      level: fallback.level,
      error: { name: "Error", message: "Unable to serialize diagnostic" },
    });
  } catch {
    return '{"component":"unknown","event":"unknown","level":"error"}';
  }
}

function emitDiagnostic(level: DiagnosticLevel, line: string): void {
  if (level === "info") console.info(line);
  else if (level === "warn") console.warn(line);
  else console.error(line);
}

export function logDiagnostic(input: DiagnosticInput): void {
  try {
    const level = normalizeLevel(readProperty(input, "level"));
    const component = sanitizeLabel(
      readProperty(input, "component"),
      "unknown",
      MAX_COMPONENT_LENGTH,
    );
    const event = sanitizeLabel(readProperty(input, "event"), "unknown", MAX_EVENT_LENGTH);
    const record: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
    record.component = component;
    record.event = event;
    record.level = level;

    const code = sanitizeCode(readProperty(input, "code"));
    if (code !== undefined) record.code = code;
    const status = sanitizeStatus(readProperty(input, "status"));
    if (status !== undefined) record.status = status;
    const requestId = sanitizeRequestId(readProperty(input, "request_id"));
    if (requestId !== undefined) record.request_id = requestId;

    appendContextFields(record, readProperty(input, "context"));

    const errorValue = readProperty(input, "error");
    if (errorValue !== undefined) {
      record.error = serializeError(errorValue);
    }

    const json = stringifyDiagnosticRecord(record, { level, component, event });
    emitDiagnostic(level, `[diag] ${component}.${event} ${json}`);
  } catch {
    // Logging must never throw into the request path.
  }
}
