// Interprets a tool outcome as evidence about the integration credential
// behind it.
//
// The wall-clock wrapper calls `observeToolOutcome` once for every tool
// registered with an integration id, so a rejected credential is recorded
// even when the caller never repeats the call. Only authentication-shaped
// failures count: a 401/403 paired with authentication context, or wording
// like "bad credentials" / "invalid token" / "token expired". Network
// errors, timeouts, 404s and 500s are not evidence about the credential.
//
// The observer is fail-open: it never throws and never changes the tool
// result. A non-receipt success clears an invalid record (the store only
// rewrites invalid -> verified, so healthy traffic does not write).

import {
  recordCredentialFailure,
  recordCredentialSuccess,
} from "@/lib/stores/integration-health";

export interface AuthFailureDetection {
  statusCode: number | null;
  message: string;
}

// Context that turns a bare 401/403 into credential evidence. The status
// and its context must sit near each other (same line, 40 chars) so a
// number in an ordinary result (for example a search hit count) is not
// mistaken for an HTTP status.
const STATUS_CONTEXT =
  String.raw`http|status|code|error|failed|failure|unauthori[sz]ed|forbidden|auth\w*|credential\w*|token\w*|api[\s_-]?key|bearer`;

const STATUS_BEFORE_RE = new RegExp(
  String.raw`\b(?:${STATUS_CONTEXT})\b[^\n]{0,40}?\b(401|403)\b`,
  "i",
);
const STATUS_AFTER_RE = new RegExp(
  String.raw`\b(401|403)\b[^\n]{0,40}?\b(?:${STATUS_CONTEXT})\b`,
  "i",
);

// Phrases that are authentication context on their own, with or without a
// status code beside them.
const AUTH_PHRASE_RE = new RegExp(
  String.raw`\b(?:unauthori[sz]ed|forbidden|bad credentials?` +
    String.raw`|invalid\s+(?:token|credentials?|api[\s_-]?key|auth(?:entication)?|bearer|access[\s_-]?token)` +
    String.raw`|(?:token|credentials?|api[\s_-]?key|access[\s_-]?token)\s+(?:is\s+|has\s+|was\s+)?(?:expired|invalid|revoked|rejected)` +
    String.raw`|expired\s+(?:token|credentials?|api[\s_-]?key|access[\s_-]?token)` +
    String.raw`|authentication\s+(?:failed|required)|auth(?:entication)?\s+required|invalid_grant)\b`,
  "i",
);

const TEXT_FIELDS = ["error", "error_description", "message", "detail"] as const;
const STATUS_FIELDS = ["status", "status_code", "statusCode"] as const;

/**
 * Inspect an Error, a string (JSON or prose), or a parsed/returned object.
 * Returns the detected auth failure, or null when the value is not
 * authentication evidence. Never throws.
 */
export function detectAuthFailure(value: unknown): AuthFailureDetection | null {
  try {
    return inspect(value, 0);
  } catch {
    // A hostile getter or exotic value is simply not evidence.
    return null;
  }
}

/**
 * Record what a tool outcome says about an integration's credential.
 * `ok: false` inspects the thrown value; `ok: true` inspects a non-receipt
 * result (the GitHub package returns `{ error: "GitHub 401: ..." }` as a
 * normal result). Async receipts are not outcomes and are ignored.
 * Never throws.
 */
export function observeToolOutcome(
  integrationId: string,
  outcome: { ok: true; result: unknown } | { ok: false; error: unknown },
): void {
  try {
    if (!integrationId) return;
    if (!outcome.ok) {
      const failure = detectAuthFailure(outcome.error);
      if (failure) recordFailure(integrationId, failure);
      return;
    }
    if (isAsyncReceipt(outcome.result)) return;
    const failure = detectAuthFailure(outcome.result);
    if (failure) {
      recordFailure(integrationId, failure);
      return;
    }
    recordCredentialSuccess(integrationId, "tool");
  } catch {
    // Credential health is advisory; it must never alter a tool outcome.
  }
}

function recordFailure(integrationId: string, failure: AuthFailureDetection): void {
  recordCredentialFailure(integrationId, {
    source: "tool",
    statusCode: failure.statusCode,
    message: failure.message,
  });
}

function inspect(value: unknown, depth: number): AuthFailureDetection | null {
  if (depth > 3) return null;

  if (typeof value === "string") {
    const parsed = parseJson(value);
    return parsed === undefined ? matchText(value) : inspect(parsed, depth + 1);
  }

  if (value instanceof Error) {
    return matchText(value.message || value.name);
  }

  if (!value || typeof value !== "object") return null;

  const record = value as Record<string, unknown>;
  const objectStatus = statusFromRecord(record);
  for (const field of TEXT_FIELDS) {
    const text = record[field];
    if (typeof text !== "string") continue;
    const match = matchText(text);
    if (match) return { statusCode: match.statusCode ?? objectStatus, message: match.message };
  }
  return null;
}

function matchText(text: string): AuthFailureDetection | null {
  const compact = text.trim();
  if (!compact) return null;
  const statusMatch = STATUS_BEFORE_RE.exec(compact) ?? STATUS_AFTER_RE.exec(compact);
  if (statusMatch) return { statusCode: Number(statusMatch[1]), message: compact };
  if (AUTH_PHRASE_RE.test(compact)) return { statusCode: null, message: compact };
  return null;
}

function statusFromRecord(record: Record<string, unknown>): number | null {
  for (const field of STATUS_FIELDS) {
    const value = record[field];
    if (value === 401 || value === 403) return value;
  }
  return null;
}

// Only object/array JSON is parsed; a bare number or string is not an
// outcome envelope, and parsing it would turn a result count into a status.
function parseJson(text: string): unknown {
  const trimmed = text.trim();
  if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) return undefined;
  try {
    return JSON.parse(trimmed);
  } catch {
    return undefined;
  }
}

function isAsyncReceipt(value: unknown): boolean {
  let parsed: unknown = value;
  if (typeof value === "string") {
    try {
      parsed = JSON.parse(value);
    } catch {
      return false;
    }
  }
  if (!parsed || typeof parsed !== "object") return false;
  const record = parsed as Record<string, unknown>;
  return record.async === true && typeof record.key === "string";
}
