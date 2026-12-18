import { errorJson, errorResponse } from "./responses";
import { attachRequestId, resolveRequestId } from "./request-id";
import { logDiagnostic } from "@/lib/logging/diagnostic";

export interface RouteRequestLike {
  headers: Headers;
  method?: string;
  url?: string;
  nextUrl?: { pathname?: string };
}

export interface RouteFailureInput {
  /** Safe public message returned in `{ error }`. */
  message: string;
  status?: number;
  code?: string;
  /** Preserve an existing structured error body instead of `{ error: message }`. */
  body?: Record<string, unknown> & { error: unknown };
  headers?: HeadersInit;
  event?: string;
  context?: Record<string, unknown>;
}

function routePath(req: RouteRequestLike | undefined): string | undefined {
  if (!req) return undefined;
  if (typeof req.nextUrl?.pathname === "string" && req.nextUrl.pathname) return req.nextUrl.pathname;
  if (typeof req.url === "string") {
    try {
      return new URL(req.url).pathname;
    } catch {
      return undefined;
    }
  }
  return undefined;
}

/**
 * Build a failed route response, attach the request ID, and log a structured
 * diagnostic with the full error. Full stack/cause details stay in logs; the
 * response carries only the safe message/body and the correlation header.
 */
export function routeFailureResponse(
  req: RouteRequestLike | undefined,
  error: unknown,
  input: RouteFailureInput,
): ReturnType<typeof errorResponse> {
  const requestId = resolveRequestId(req?.headers ?? new Headers());
  const status = input.status ?? 500;
  const response = input.body
    ? errorJson(input.body, { status })
    : errorResponse(input.message, status);
  if (input.headers) {
    const headers = new Headers(input.headers);
    for (const [name, value] of headers) response.headers.set(name, value);
  }
  attachRequestId(response, requestId);

  const method = typeof req?.method === "string" && req.method ? req.method : undefined;
  const route = routePath(req);
  logDiagnostic({
    level: status >= 500 ? "error" : "warn",
    component: "api",
    event: input.event ?? "route_failed",
    ...(error !== undefined ? { error } : {}),
    ...(input.code ? { code: input.code } : {}),
    status,
    request_id: requestId,
    context: {
      ...(method ? { method } : {}),
      ...(route ? { route } : {}),
      ...(input.context ?? {}),
    },
  });
  return response;
}
