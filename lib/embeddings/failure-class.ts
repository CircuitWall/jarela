/**
 * Which embedding failures are the chunk's fault and which are ours (ADR-0153).
 *
 * A chunk is marked terminally failed (`document_chunks.embed_failed_at`) so the indexer stops
 * re-submitting it every tick. That is right only when the *input* cannot be embedded. A code
 * bug, a missing runtime or a wrong configuration says nothing about the chunk, and marking it
 * terminal silently drops the chunk from semantic search until someone re-indexes the source.
 */

/**
 * Failures the bundled local model reports about the input itself. The messages are exact
 * strings from `lib/embeddings/local-inference-worker.mjs`, so SQL can match them with `IN`.
 */
export const CONTENT_FAILURE_MESSAGES: readonly string[] = [
  "cannot embed empty text with the local model",
  "local embedding contains a non-finite value",
  "local embedding returned a zero vector",
];

/** How long a terminal failure that is not a recognized content failure waits before one retry. */
export const UNRECOGNIZED_FAILURE_RETRY_AFTER_MS = 7 * 24 * 60 * 60 * 1000;

export function isContentFailureMessage(message: string | null | undefined): boolean {
  return typeof message === "string" && CONTENT_FAILURE_MESSAGES.includes(message);
}

const PROGRAMMING_ERROR_NAMES = new Set([
  "TypeError", "ReferenceError", "RangeError", "SyntaxError", "EvalError", "URIError",
]);

/**
 * True for errors that describe the running code or environment rather than the input: built-in
 * programming errors and Node's internal `ERR_*` codes (for example `ERR_INVALID_ARG_TYPE`,
 * the failure that froze 111,230 chunks in one install). Worker errors keep their `name`, so
 * this works for errors that crossed the worker boundary.
 */
export function isInfrastructureError(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  const { name, code } = error as { name?: unknown; code?: unknown };
  if (typeof name === "string" && PROGRAMMING_ERROR_NAMES.has(name)) return true;
  return typeof code === "string" && code.startsWith("ERR_");
}

/**
 * Decides whether a failure of ONE input is permanent. `transient` is the caller's retry
 * classification (429, 5xx, network). `local` is true when the bundled model produced the
 * error: its only permanent failures are the content messages above; anything else from it is
 * ours. Provider failures keep the existing rule (a non-transient 4xx is about the request)
 * except for programming errors, which are never about the request.
 */
export function isTerminalEmbedFailure(
  error: unknown,
  options: { transient: boolean; local: boolean },
): boolean {
  if (options.transient) return false;
  if (options.local) {
    const message = typeof error === "object" && error !== null ? (error as { message?: unknown }).message : undefined;
    return isContentFailureMessage(typeof message === "string" ? message : null);
  }
  return !isInfrastructureError(error);
}
