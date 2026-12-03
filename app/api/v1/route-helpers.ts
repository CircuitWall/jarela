import { NextResponse } from "next/server";
import { performance } from "node:perf_hooks";
import type { z } from "zod";
import { errorResponse } from "@/lib/api/responses";

// Like validateBody, but with endpoint-specific error strings for malformed JSON and a failed schema.
export async function readJsonBody<S extends z.ZodTypeAny>(
  req: Request,
  schema: S,
  errors: { json: string; shape: string },
): Promise<z.infer<S> | NextResponse> {
  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return errorResponse(errors.json, 400);
  }
  const parsed = schema.safeParse(body);
  return parsed.success ? parsed.data : errorResponse(errors.shape, 400);
}

// Runs fn and returns its result with the elapsed milliseconds (for Server-Timing).
export function timed<T>(fn: () => T): [T, number] {
  const started = performance.now();
  const value = fn();
  return [value, performance.now() - started];
}

export async function timedAsync<T>(fn: () => Promise<T>): Promise<[T, number]> {
  const started = performance.now();
  const value = await fn();
  return [value, performance.now() - started];
}
