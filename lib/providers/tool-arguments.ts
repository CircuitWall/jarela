export const TRUNCATED_TOOL_CALL_MESSAGE =
  "Model truncated a tool call at max_tokens. Increase the model output-token limit and retry; " +
  "the incomplete tool call was not executed.";

const INVALID_TOOL_ARGUMENTS_MESSAGE =
  "Provider returned malformed or incomplete tool-call arguments; expected a complete JSON object. " +
  "Tool calls from this model step were not executed. Retry with complete arguments or a larger output-token limit.";

const DIAGNOSTIC_SNIPPET_MAX_CHARS = 120;

const REPAIR_RAW_CONTROL_CHARACTERS = "raw-control-characters";
const REPAIR_ESCAPED_CLOSING_QUOTE = "escaped-closing-quote";

const CONTROL_CHARACTER_ESCAPES: Readonly<Record<number, string>> = {
  0x08: "\\b",
  0x09: "\\t",
  0x0a: "\\n",
  0x0c: "\\f",
  0x0d: "\\r",
};

export interface ToolArgumentDiagnostics {
  index?: number;
  id?: string;
  name?: string;
  provider?: string;
  model?: string;
  source?: "stream" | "invoke";
}

export interface ParsedToolArguments {
  value: Record<string, unknown>;
  /** Strict JSON text to hand downstream; equals the input unless repaired. */
  raw: string;
  /** Applied repair names in order; empty when strict parsing succeeded. */
  repairs: string[];
}

type StrictParseResult =
  | { kind: "object"; value: Record<string, unknown> }
  | { kind: "other" }
  | { kind: "invalid"; position: number | null };

interface TextRepair {
  text: string;
  changed: boolean;
}

interface ToolArgumentRepair {
  raw: string;
  repairs: string[];
}

function boundedSnippet(raw: string): string {
  const collapsed = raw.replace(/[\r\n\t]+/g, " ");
  return collapsed.length <= DIAGNOSTIC_SNIPPET_MAX_CHARS
    ? collapsed
    : `${collapsed.slice(0, DIAGNOSTIC_SNIPPET_MAX_CHARS)}…`;
}

function jsonErrorPosition(error: unknown, raw: string): number | null {
  const message = error instanceof Error ? error.message : "";
  const match = /at position (\d+)/.exec(message);
  if (match) {
    const position = Number(match[1]);
    return Number.isSafeInteger(position) ? position : null;
  }
  if (/Unexpected end of JSON input/i.test(message)) return raw.length;
  return null;
}

function strictParseJsonObject(raw: string): StrictParseResult {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch (error) {
    return { kind: "invalid", position: jsonErrorPosition(error, raw) };
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) return { kind: "other" };
  return { kind: "object", value: value as Record<string, unknown> };
}

// One structured line per failed parse so a failed turn leaves forensic
// evidence (which call, how long, and a short bounded snippet). The thrown
// error stays unchanged and never carries payload content.
export function logMalformedToolArguments(
  raw: string,
  diagnostics: ToolArgumentDiagnostics = {},
  parsePosition: number | null = null,
): void {
  const record = {
    index: diagnostics.index ?? null,
    id: diagnostics.id || null,
    name: diagnostics.name || null,
    length: raw.length,
    snippet: boundedSnippet(raw),
    parse_position: parsePosition,
    provider: diagnostics.provider ?? null,
    model: diagnostics.model ?? null,
    source: diagnostics.source ?? null,
  };
  try {
    console.warn(`[tool-arguments] malformed tool-call arguments ${JSON.stringify(record)}`);
  } catch {
    // Diagnostics must never mask the parse error.
  }
}

function logRepairedToolArguments(
  raw: string,
  repairs: readonly string[],
  parsePosition: number | null,
  diagnostics: ToolArgumentDiagnostics = {},
): void {
  const record = {
    index: diagnostics.index ?? null,
    id: diagnostics.id || null,
    name: diagnostics.name || null,
    length: raw.length,
    repairs,
    parse_position: parsePosition,
    provider: diagnostics.provider ?? null,
    model: diagnostics.model ?? null,
    source: diagnostics.source ?? null,
  };
  try {
    console.warn(`[tool-arguments] repaired malformed tool-call arguments ${JSON.stringify(record)}`);
  } catch {
    // Diagnostics must never mask the repair.
  }
}

// Raw newlines/tabs inside JSON strings are a frequent long-payload defect.
// Control characters are never valid inside a JSON string, so escaping them
// preserves the intended text without guessing.
function escapeRawControlCharacters(raw: string): TextRepair {
  let out = "";
  let inString = false;
  let escaped = false;
  let changed = false;
  for (let index = 0; index < raw.length; index += 1) {
    const char = raw[index];
    if (!inString) {
      if (char === '"') inString = true;
      out += char;
      continue;
    }
    if (escaped) {
      escaped = false;
      out += char;
      continue;
    }
    if (char === "\\") {
      escaped = true;
      out += char;
      continue;
    }
    if (char === '"') {
      inString = false;
      out += char;
      continue;
    }
    const code = raw.charCodeAt(index);
    if (code < 0x20) {
      changed = true;
      out += CONTROL_CHARACTER_ESCAPES[code] ?? `\\u${code.toString(16).padStart(4, "0")}`;
      continue;
    }
    out += char;
  }
  return { text: changed ? out : raw, changed };
}

// Some models escape a string's closing quote (`"url/\"`), which makes the
// parser swallow the following comma and key. A `\"` immediately before a
// structural delimiter can only be that escaped closing quote; the caller
// still requires the repaired text to parse as a complete object.
function repairEscapedClosingQuotes(raw: string): TextRepair {
  let out = "";
  let inString = false;
  let changed = false;
  for (let index = 0; index < raw.length; index += 1) {
    const char = raw[index];
    if (!inString) {
      if (char === '"') inString = true;
      out += char;
      continue;
    }
    if (char !== "\\") {
      if (char === '"') inString = false;
      out += char;
      continue;
    }
    const next = raw[index + 1];
    if (next === '"' && followsStructuralDelimiter(raw, index + 2)) {
      out += '"';
      inString = false;
      changed = true;
      index += 1;
      continue;
    }
    out += char;
    if (next !== undefined) {
      out += next;
      index += 1;
    }
  }
  return { text: changed ? out : raw, changed };
}

function followsStructuralDelimiter(raw: string, start: number): boolean {
  let index = start;
  while (index < raw.length && /\s/.test(raw[index])) index += 1;
  const next = raw[index];
  return next === "," || next === "}" || next === "]";
}

function repairToolArgumentJson(raw: string): ToolArgumentRepair | null {
  const repairs: string[] = [];
  const recordRepair = (name: string): void => {
    if (!repairs.includes(name)) repairs.push(name);
  };
  let candidate = raw;
  const controls = escapeRawControlCharacters(candidate);
  if (controls.changed) {
    candidate = controls.text;
    recordRepair(REPAIR_RAW_CONTROL_CHARACTERS);
    if (strictParseJsonObject(candidate).kind === "object") return { raw: candidate, repairs };
  }
  const quotes = repairEscapedClosingQuotes(candidate);
  if (quotes.changed) {
    candidate = quotes.text;
    recordRepair(REPAIR_ESCAPED_CLOSING_QUOTE);
    // A broken closing quote hides later strings from the first control pass;
    // re-run it once on the quote-repaired text.
    const afterQuotes = escapeRawControlCharacters(candidate);
    if (afterQuotes.changed) {
      candidate = afterQuotes.text;
      recordRepair(REPAIR_RAW_CONTROL_CHARACTERS);
    }
    if (strictParseJsonObject(candidate).kind === "object") return { raw: candidate, repairs };
  }
  return null;
}

export function parseToolArgumentsWithRepair(
  raw: string,
  diagnostics: ToolArgumentDiagnostics = {},
): ParsedToolArguments {
  const strict = strictParseJsonObject(raw);
  if (strict.kind === "object") return { value: strict.value, raw, repairs: [] };
  if (strict.kind === "other") {
    logMalformedToolArguments(raw, diagnostics);
    throw new Error(INVALID_TOOL_ARGUMENTS_MESSAGE);
  }
  const repaired = repairToolArgumentJson(raw);
  if (repaired) {
    const parsed = strictParseJsonObject(repaired.raw);
    if (parsed.kind === "object") {
      logRepairedToolArguments(raw, repaired.repairs, strict.position, diagnostics);
      return { value: parsed.value, raw: repaired.raw, repairs: repaired.repairs };
    }
  }
  logMalformedToolArguments(raw, diagnostics, strict.position);
  throw new Error(INVALID_TOOL_ARGUMENTS_MESSAGE);
}

export function parseToolArguments(
  raw: string,
  diagnostics?: ToolArgumentDiagnostics,
): Record<string, unknown> {
  return parseToolArgumentsWithRepair(raw, diagnostics).value;
}

// Lenient replay parse for adapters that re-send prior tool calls: malformed
// stored arguments degrade to `{}` instead of failing the whole request.
export function parseJsonOrEmpty(raw: string | undefined): unknown {
  try {
    return JSON.parse(raw ?? "{}");
  } catch {
    return {};
  }
}
