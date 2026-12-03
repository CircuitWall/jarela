// ADR-0058. SSE log feed (`?since=<seq>` on reconnect); `?recent=<N>` returns a JSON snapshot.

import { NextRequest, NextResponse } from "next/server";
import { sseResponse } from "@/lib/api/sse";
import { recentEntries, subscribe, installConsolePatch, type LogEntry } from "@/lib/logging/sink";

// Dev skips the boot hook that installs the console patch, so install it lazily.
let _patched = false;
function ensurePatched(): void {
  if (_patched) return;
  installConsolePatch();
  _patched = true;
}

const enc = new TextEncoder();
const sse = (obj: unknown) => enc.encode(`data: ${JSON.stringify(obj)}\n\n`);

export async function GET(req: NextRequest) {
  ensurePatched();
  const url = new URL(req.url);
  const recentParam = url.searchParams.get("recent");
  if (recentParam) {
    const n = Math.max(0, Math.min(2000, Number(recentParam) | 0));
    return NextResponse.json({ entries: recentEntries(n) });
  }

  const sinceParam = url.searchParams.get("since");
  const sinceSeq = sinceParam ? Math.max(0, Number(sinceParam) | 0) : 0;

  let cleanup: (() => void) | null = null;

  const stream = new ReadableStream({
    start(controller) {
      let clientGone = false;
      const safeEnqueue = (chunk: Uint8Array): void => {
        if (clientGone) return;
        try { controller.enqueue(chunk); } catch { clientGone = true; }
      };

      for (const entry of recentEntries()) {
        if (entry.seq > sinceSeq) safeEnqueue(sse(entry));
      }

      const unsubscribe = subscribe((entry: LogEntry) => safeEnqueue(sse(entry)));

      const heartbeat = setInterval(() => safeEnqueue(enc.encode(": heartbeat\n\n")), 25_000);
      heartbeat.unref?.();

      cleanup = () => {
        clientGone = true;
        clearInterval(heartbeat);
        unsubscribe();
      };
    },
    cancel() { cleanup?.(); },
  });

  return sseResponse(stream);
}
