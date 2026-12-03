// ADR-0009

export interface SseResponseOptions {
  disableProxyBuffering?: boolean;
}

export function sseResponse(stream: ReadableStream, opts: SseResponseOptions = {}): Response {
  const { disableProxyBuffering = true } = opts;
  const headers: Record<string, string> = {
    "Content-Type": "text/event-stream",
    "Cache-Control": "no-cache",
    Connection: "keep-alive",
  };
  if (disableProxyBuffering) headers["X-Accel-Buffering"] = "no";
  return new Response(stream, { headers });
}
