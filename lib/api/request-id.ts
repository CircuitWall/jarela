import { normalizeRequestId, REQUEST_ID_HEADER } from "@/api/error-presentation";

function generateRequestId(): string {
  const cryptoApi = globalThis.crypto;
  if (cryptoApi && typeof cryptoApi.randomUUID === "function") return cryptoApi.randomUUID();
  return `req-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

export function resolveRequestId(headers: Headers): string {
  return normalizeRequestId(headers.get(REQUEST_ID_HEADER)) ?? generateRequestId();
}

export function requestIdFromHeaders(headers: Headers): string | null {
  return normalizeRequestId(headers.get(REQUEST_ID_HEADER));
}

export function withRequestIdHeader(headers: Headers, requestId: string): Headers {
  const next = new Headers(headers);
  next.set(REQUEST_ID_HEADER, requestId);
  return next;
}

export function attachRequestId<T extends Response>(response: T, requestId: string): T {
  response.headers.set(REQUEST_ID_HEADER, requestId);
  return response;
}
