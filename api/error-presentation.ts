// Shared, browser-safe error presentation contract for the API client, UI
// notifications, and background notification formatters. Full diagnostics stay
// in server logs; this module produces a human summary and sanitized detail.

export const REQUEST_ID_HEADER = "x-request-id";

export type ErrorContextValue = string | number | boolean | null | undefined;
export type ErrorContext = Record<string, ErrorContextValue>;

export interface ErrorAction {
  label: string;
  kind: "retry" | "navigate" | "logs";
  href?: string;
}

export interface ErrorPresentation {
  code: string;
  title: string;
  summary: string;
  details?: string;
  retryable?: boolean;
  action?: ErrorAction;
  context?: ErrorContext;
  requestId?: string;
  status?: number;
}

export interface ErrorPresentationInput {
  error: unknown;
  fallbackTitle: string;
  title?: string;
  summary?: string;
  details?: string;
  action?: ErrorAction;
  context?: ErrorContext;
  retryable?: boolean;
}

export const DEFAULT_ERROR_SUMMARY =
  "Something went wrong. Open the details or server logs for more information, then try again.";

interface ErrorShape {
  name?: unknown;
  message?: unknown;
  status?: unknown;
  code?: unknown;
  requestId?: unknown;
  request_id?: unknown;
  serverMessage?: unknown;
  detail?: unknown;
  retryable?: unknown;
}

interface ErrorCopy {
  title: string;
  summary: string;
  retryable?: boolean;
}

const CODE_COPY: Record<string, ErrorCopy> = {
  auth_failed: {
    title: "Credential rejected",
    summary: "The model provider rejected this credential. Update it in Settings → Credentials, then try again.",
    retryable: false,
  },
  invalid_api_key: {
    title: "Credential rejected",
    summary: "The model provider rejected this credential. Update it in Settings → Credentials, then try again.",
    retryable: false,
  },
  rate_limited: {
    title: "Rate limited",
    summary: "The model provider is temporarily limiting requests. Wait a moment and try again, or switch models.",
    retryable: true,
  },
  stream_error: {
    title: "Connection interrupted",
    summary: "The response stream ended before the model finished. Try again.",
    retryable: true,
  },
  no_model: {
    title: "No model configured",
    summary: "Choose a model for this agent in Settings → Models, then try again.",
    retryable: false,
  },
  run_idle_timeout: {
    title: "Run timed out",
    summary: "The run stopped because the provider stopped making progress. Try again.",
    retryable: true,
  },
  run_max_timeout: {
    title: "Run time limit reached",
    summary: "The run exceeded its allowed runtime and was stopped. Try a shorter request or split the work.",
    retryable: false,
  },
  context_length_exceeded: {
    title: "Context too long",
    summary: "The conversation is longer than the model can accept. Trim the history or start a new thread, then retry.",
    retryable: false,
  },
  recursion_limit: {
    title: "Too many steps",
    summary: "The agent hit its tool-call step limit before finishing. Simplify the request or start a new thread.",
    retryable: false,
  },
  empty_response: {
    title: "Empty response",
    summary: "The model returned an empty response. Check the model configuration, then try again.",
    retryable: true,
  },
  delegation_cost_budget: {
    title: "Delegation budget reached",
    summary: "The delegated task would exceed its cost budget. Adjust the budget or split the task.",
    retryable: false,
  },
  max_tokens_exhausted: {
    title: "Response cut off",
    summary: "The model hit its output token limit before producing content. Increase the output limit or shorten the request.",
    retryable: false,
  },
  run_prepare_error: {
    title: "Couldn't prepare the run",
    summary: "Jarela couldn't assemble the request context. Check the model and agent settings, then try again.",
    retryable: false,
  },
  transcript_persist_failed: {
    title: "Couldn't save message",
    summary: "The message wasn't saved to the conversation. Check the server logs and try again.",
    retryable: true,
  },
  queue_full: {
    title: "Agent busy",
    summary: "This agent already has a response in progress. Wait for it to finish, then try again.",
    retryable: true,
  },
  invalid_boundary: {
    title: "Context boundary unavailable",
    summary: "The selected context boundary is no longer available. Refresh the thread and try again.",
    retryable: false,
  },
};

const STATUS_COPY: Record<number, ErrorCopy> = {
  400: { title: "Request rejected", summary: "The request wasn't accepted. Check the values and try again." },
  401: { title: "Not authorized", summary: "You don't have permission to do that. Check access settings and try again." },
  403: { title: "Not authorized", summary: "You don't have permission to do that. Check access settings and try again." },
  404: { title: "Not found", summary: "That item no longer exists. Refresh and try again." },
  408: { title: "Request timed out", summary: "The server took too long to respond. Try again.", retryable: true },
  409: { title: "Conflict", summary: "That action conflicts with the current state. Refresh and try again." },
  413: { title: "Too large", summary: "The request is too large to send. Reduce its size and try again." },
  422: { title: "Invalid input", summary: "Some of the submitted values weren't accepted. Check them and try again." },
  423: { title: "Locked", summary: "The app is locked. Unlock it and try again." },
  429: {
    title: "Too many requests",
    summary: "Too many requests were sent in a short time. Wait a moment and try again.",
    retryable: true,
  },
};

export interface ErrorClassification {
  code: string;
  title?: string;
  summary: string;
  retryable?: boolean;
  status?: number;
  requestId?: string;
}

const FINGERPRINT_CONTEXT_KEYS = [
  "panel",
  "action",
  "route",
  "agent_id",
  "thread_id",
  "task_id",
  "bridge_id",
  "source_id",
  "provider",
  "model",
  "model_id",
] as const;

function asShape(err: unknown): ErrorShape | null {
  return err != null && typeof err === "object" ? (err as ErrorShape) : null;
}

function nonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

export function normalizeRequestId(value: unknown): string | null {
  const text = nonEmptyString(value);
  return text && /^[A-Za-z0-9._:-]{1,128}$/.test(text) ? text : null;
}

function extractStatus(error: unknown, shape: ErrorShape | null): number | undefined {
  const direct = shape?.status;
  if (typeof direct === "number" && Number.isFinite(direct)) return direct;
  const message = typeof error === "string" ? error : shape?.message;
  if (typeof message === "string") {
    const match = /\b([45]\d{2})\b/.exec(message);
    if (match) return Number(match[1]);
  }
  return undefined;
}

function isAbortError(shape: ErrorShape | null): boolean {
  if (!shape) return false;
  return shape.name === "AbortError" || shape.code === "ABORT_ERR" || shape.code === 20;
}

function isNetworkError(shape: ErrorShape | null): boolean {
  if (!shape) return false;
  const message = typeof shape.message === "string" ? shape.message.toLowerCase() : "";
  if (/failed to fetch|networkerror|network request|econn|enotfound|etimedout|fetch failed/.test(message)) {
    return true;
  }
  return shape.code === "ECONNREFUSED" || shape.code === "ENOTFOUND" || shape.code === "ETIMEDOUT";
}

function statusCopy(status: number): ErrorCopy | undefined {
  const exact = STATUS_COPY[status];
  if (exact) return exact;
  if (status >= 500 && status <= 504) {
    return {
      title: "Server error",
      summary: "The server couldn't complete the request. Check the logs for details, then try again.",
      retryable: true,
    };
  }
  if (status >= 400 && status < 500) {
    return { title: "Request rejected", summary: "The request was rejected. Check the details and try again." };
  }
  return undefined;
}

export function classifyError(error: unknown): ErrorClassification {
  const shape = asShape(error);
  const status = extractStatus(error, shape);
  const requestId = normalizeRequestId(shape?.requestId) ?? normalizeRequestId(shape?.request_id) ?? undefined;

  if (isAbortError(shape)) {
    return {
      code: "cancelled",
      title: "Cancelled",
      summary: "The request was cancelled before it finished.",
      retryable: false,
      status,
      requestId,
    };
  }

  if (isNetworkError(shape)) {
    return {
      code: "network_unreachable",
      title: "Network unreachable",
      summary: "Jarela couldn't reach the local server. Check that it is still running, then try again.",
      retryable: true,
      status,
      requestId,
    };
  }

  const rawCode = nonEmptyString(shape?.code);
  const codeCopy = rawCode ? CODE_COPY[rawCode] : undefined;
  const fallbackStatusCopy = status !== undefined ? statusCopy(status) : undefined;
  const copy = codeCopy ?? fallbackStatusCopy;
  const code = rawCode ?? (status !== undefined ? `http_${status}` : "unknown");
  const requestedRetryable = typeof shape?.retryable === "boolean" ? shape.retryable : undefined;

  return {
    code,
    ...(copy ? { title: copy.title, summary: copy.summary } : { summary: DEFAULT_ERROR_SUMMARY }),
    ...(requestedRetryable !== undefined
      ? { retryable: requestedRetryable }
      : copy?.retryable !== undefined
        ? { retryable: copy.retryable }
        : {}),
    ...(status !== undefined ? { status } : {}),
    ...(requestId ? { requestId } : {}),
  };
}

export function defaultErrorTitle(error: unknown): string | null {
  return classifyError(error).title ?? null;
}

function describeCause(error: unknown): string {
  if (error == null) return "(no error provided)";
  if (error instanceof Error) {
    const head = error.stack || `${error.name}: ${error.message}`;
    const cause = "cause" in error ? (error as { cause?: unknown }).cause : undefined;
    return cause === undefined ? head : `${head}\nCaused by: ${describeCause(cause)}`;
  }
  if (typeof error === "string") return error;
  try {
    return JSON.stringify(error, replacerForErrors, 2) ?? String(error);
  } catch {
    return String(error);
  }
}

function replacerForErrors(_key: string, value: unknown): unknown {
  if (value instanceof Error) {
    const shape = value as Error & { code?: unknown; status?: unknown; cause?: unknown };
    return {
      name: value.name,
      message: value.message,
      ...(shape.code !== undefined ? { code: shape.code } : {}),
      ...(shape.status !== undefined ? { status: shape.status } : {}),
      ...(value.stack ? { stack: value.stack } : {}),
      ...(shape.cause !== undefined ? { cause: shape.cause } : {}),
    };
  }
  return value;
}

export function formatErrorDetails(
  error: unknown,
  meta: { code?: string; status?: number; requestId?: string } = {},
): string {
  const shape = asShape(error);
  const lines: string[] = [];
  if (meta.status !== undefined) lines.push(`HTTP status: ${meta.status}`);
  if (meta.code) lines.push(`Error code: ${meta.code}`);
  if (meta.requestId) lines.push(`Request ID: ${meta.requestId}`);
  const serverMessage = nonEmptyString(shape?.serverMessage);
  const detail = nonEmptyString(shape?.detail);
  if (serverMessage) lines.push(`Server message: ${serverMessage}`);
  if (detail) lines.push(`Detail: ${detail}`);
  lines.push(`Error: ${describeCause(error)}`);
  return lines.join("\n");
}

function compactContext(context: ErrorContext | undefined): ErrorContext | undefined {
  if (!context) return undefined;
  const entries = Object.entries(context).filter(([, value]) => value !== undefined);
  return entries.length > 0 ? Object.fromEntries(entries) : undefined;
}

export function toErrorPresentation(input: ErrorPresentationInput): ErrorPresentation {
  const classification = classifyError(input.error);
  const fallbackTitle = nonEmptyString(input.fallbackTitle) ?? classification.title ?? "Something went wrong";
  const title = nonEmptyString(input.title) ?? fallbackTitle;
  const summary = nonEmptyString(input.summary) ?? classification.summary;
  const details =
    nonEmptyString(input.details) ??
    formatErrorDetails(input.error, {
      ...(classification.status !== undefined ? { status: classification.status } : {}),
      ...(classification.code ? { code: classification.code } : {}),
      ...(classification.requestId ? { requestId: classification.requestId } : {}),
    });
  const context = compactContext(input.context);
  const retryable = input.retryable ?? classification.retryable;

  return {
    code: classification.code,
    title,
    summary,
    details,
    ...(retryable !== undefined ? { retryable } : {}),
    ...(input.action ? { action: input.action } : {}),
    ...(context ? { context } : {}),
    ...(classification.requestId ? { requestId: classification.requestId } : {}),
    ...(classification.status !== undefined ? { status: classification.status } : {}),
  };
}

function fingerprintPart(value: ErrorContextValue): string | null {
  if (value === undefined || value === null) return null;
  const text = String(value).trim().replace(/\s+/g, " ").slice(0, 160);
  return text || null;
}

export function errorFingerprint(
  presentation: Pick<ErrorPresentation, "code" | "title" | "context">,
  explicitKey?: string,
): string {
  const explicit = nonEmptyString(explicitKey);
  if (explicit) return explicit;
  const parts = [
    presentation.code || "unknown",
    presentation.title.trim().toLowerCase().replace(/\s+/g, " ").slice(0, 160),
  ];
  for (const key of FINGERPRINT_CONTEXT_KEYS) {
    const part = fingerprintPart(presentation.context?.[key]);
    if (part) parts.push(`${key}=${part}`);
  }
  return `error:${parts.join("|")}`;
}
