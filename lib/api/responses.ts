import { NextResponse } from "next/server";
import type { z } from "zod";
import { NOT_FOUND_ERRORS } from "./errors";

export function errorJson<T extends { error: unknown }>(body: T, init: ResponseInit): NextResponse<T> {
  return NextResponse.json(body, init);
}

export function errorResponse(message: string, status: number = 400): NextResponse {
  return errorJson({ error: message }, { status });
}

export function notFoundResponse(message: string = NOT_FOUND_ERRORS.DEFAULT): NextResponse {
  return errorResponse(message, 404);
}

export function createdResponse<T>(data: T): NextResponse {
  return NextResponse.json(data, { status: 201 });
}

export function cachedJson<T>(data: T, maxAgeSeconds: number, swrSeconds?: number): NextResponse {
  const swr = swrSeconds ? `, stale-while-revalidate=${swrSeconds}` : "";
  return NextResponse.json(data, {
    headers: {
      "Cache-Control": `private, max-age=${maxAgeSeconds}${swr}`,
    },
  });
}

export function noStoreJson<T>(data: T): NextResponse {
  return NextResponse.json(data, {
    headers: { "Cache-Control": "no-store" },
  });
}

export async function validateBody<S extends z.ZodTypeAny>(
  req: Request,
  schema: S,
): Promise<z.infer<S> | NextResponse> {
  let raw: unknown;
  try {
    raw = await req.json();
  } catch {
    return errorResponse("Request body must be valid JSON", 400);
  }
  const parsed = schema.safeParse(raw);
  if (!parsed.success) return errorResponse(parsed.error.issues[0]?.message ?? "invalid body", 400);
  return parsed.data;
}
