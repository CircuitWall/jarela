export const TRUNCATED_TOOL_CALL_MESSAGE =
  "Model truncated a tool call at max_tokens. Increase the model output-token limit and retry; " +
  "the incomplete tool call was not executed.";

const INVALID_TOOL_ARGUMENTS_MESSAGE =
  "Provider returned malformed or incomplete tool-call arguments; expected a complete JSON object. " +
  "Tool calls from this model step were not executed. Retry with complete arguments or a larger output-token limit.";

const DIAGNOSTIC_SNIPPET_MAX_CHARS = 120;

export interface ToolArgumentDiagnostics {
  index?: number;
  id?: string;
  name?: string;
  provider?: string;
  model?: string;
  source?: "stream" | "invoke";
}

function boundedSnippet(raw: string): string {
  const collapsed = raw.replace(/[\r\n\t]+/g, " ");
  return collapsed.length <= DIAGNOSTIC_SNIPPET_MAX_CHARS
    ? collapsed
    : `${collapsed.slice(0, DIAGNOSTIC_SNIPPET_MAX_CHARS)}…`;
}

// One structured line per failed parse so a failed turn leaves forensic
// evidence (which call, how long, and a short bounded snippet). The thrown
// error stays unchanged and never carries payload content.
export function logMalformedToolArguments(raw: string, diagnostics: ToolArgumentDiagnostics = {}): void {
  const record = {
    index: diagnostics.index ?? null,
    id: diagnostics.id || null,
    name: diagnostics.name || null,
    length: raw.length,
    snippet: boundedSnippet(raw),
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

export function parseToolArguments(
  raw: string,
  diagnostics?: ToolArgumentDiagnostics,
): Record<string, unknown> {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    logMalformedToolArguments(raw, diagnostics);
    throw new Error(INVALID_TOOL_ARGUMENTS_MESSAGE);
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    logMalformedToolArguments(raw, diagnostics);
    throw new Error(INVALID_TOOL_ARGUMENTS_MESSAGE);
  }
  return value as Record<string, unknown>;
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
