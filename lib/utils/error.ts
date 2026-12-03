// Coerce an arbitrary thrown value to a string message.
export function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export function errorMessageWithCause(err: unknown): string {
  if (!(err instanceof Error)) return String(err);
  const cause = "cause" in err ? err.cause : undefined;
  if (!(cause instanceof Error)) return err.message;
  const code = "code" in cause ? cause.code : undefined;
  return code ? `${err.message}: ${cause.message} (${code})` : `${err.message}: ${cause.message}`;
}

const MAX_ERROR_BODY_LENGTH = 500;

// HTTP error body for an error message: HTML error pages are suppressed,
// other bodies capped; falls back to statusText if the body can't be read.
export async function readErrorBody(res: Response): Promise<string> {
  const contentType = res.headers.get("content-type") ?? "";
  if (contentType.includes("html")) {
    return `<${contentType.split(";")[0] || "text/html"} response, no body shown>`;
  }
  const text = await res.text().catch(() => res.statusText);
  return text.length > MAX_ERROR_BODY_LENGTH ? `${text.slice(0, MAX_ERROR_BODY_LENGTH)}…` : text;
}
