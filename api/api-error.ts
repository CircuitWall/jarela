import { normalizeRequestId, REQUEST_ID_HEADER } from "./error-presentation";

const MAX_MESSAGE_LENGTH = 500;
const MAX_DETAIL_LENGTH = 2000;

export interface JarelaApiErrorInit {
  status: number;
  message: string;
  code?: string | null;
  detail?: string | null;
  requestId?: string | null;
  retryable?: boolean;
}

export class JarelaApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly serverMessage: string;
  readonly detail: string | null;
  readonly requestId: string | null;
  readonly retryable: boolean;

  constructor(init: JarelaApiErrorInit) {
    super(`${init.status} ${init.message}`);
    this.name = "JarelaApiError";
    this.status = init.status;
    this.serverMessage = init.message;
    this.code = init.code?.trim() || `http_${init.status}`;
    this.detail = init.detail ?? null;
    this.requestId = init.requestId ?? null;
    this.retryable = init.retryable ?? (init.status === 408 || init.status === 429 || init.status >= 500);
  }
}

interface ApiErrorBody {
  error?: unknown;
  message?: unknown;
  code?: unknown;
  detail?: unknown;
  request_id?: unknown;
  retryable?: unknown;
}

function bounded(value: unknown, max: number): string | null {
  if (typeof value !== "string") return null;
  const text = value.trim();
  if (!text) return null;
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

async function readBody(res: Response): Promise<{ body: ApiErrorBody | null; text: string | null }> {
  const contentType = res.headers.get("content-type") ?? "";
  if (contentType.includes("html")) return { body: null, text: null };
  let text = "";
  try {
    text = await res.text();
  } catch {
    return { body: null, text: null };
  }
  try {
    const parsed = JSON.parse(text) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return { body: parsed as ApiErrorBody, text: null };
    }
  } catch {
    /* plain-text error body */
  }
  return { body: null, text: bounded(text, MAX_MESSAGE_LENGTH) };
}

export async function apiErrorFromResponse(res: Response): Promise<JarelaApiError> {
  const { body, text } = await readBody(res);
  const message =
    bounded(body?.error, MAX_MESSAGE_LENGTH) ??
    bounded(body?.message, MAX_MESSAGE_LENGTH) ??
    text ??
    bounded(res.statusText, MAX_MESSAGE_LENGTH) ??
    "Request failed";
  const code = bounded(body?.code, 120);
  const detail = bounded(body?.detail, MAX_DETAIL_LENGTH);
  const requestId =
    normalizeRequestId(res.headers.get(REQUEST_ID_HEADER)) ?? normalizeRequestId(body?.request_id);
  const retryable = typeof body?.retryable === "boolean" ? body.retryable : undefined;
  return new JarelaApiError({
    status: res.status,
    message,
    code,
    detail,
    requestId,
    retryable,
  });
}
