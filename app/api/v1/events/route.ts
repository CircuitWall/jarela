/** @public — `GET /api/v1/events` (SSE): run, watcher, queue and activity events. See `docs/api.md`. */

import { NextRequest } from "next/server";
import { recentSince, subscribe, type AppEvent } from "@/lib/notifications/bus";
import { getActiveRunCount } from "@/lib/agents/run-registry";
import { startScheduler } from "@/lib/scheduler";
import { startAllBridges } from "@/lib/bridges/runtime";
import { sseResponse } from "@/lib/api/sse";
import { isMasterKeyLocked, onMasterKeyUnlocked } from "@/lib/crypto/master-key";

const enc = new TextEncoder();
const sse = (obj: Record<string, unknown>) => enc.encode(`data: ${JSON.stringify(obj)}\n\n`);

export function GET(req: NextRequest) {
  // Idempotent: guarantees a ticking scheduler as soon as the UI subscribes.
  startScheduler();

  // Idempotent bridge start, deferred past the PIN unlock (ADR-0063) as it reads credentials.
  const launchBridges = () => {
    void startAllBridges().catch((err) => {
      console.error("[bridges] startAllBridges failed:", err);
    });
  };
  if (isMasterKeyLocked()) onMasterKeyUnlocked(launchBridges);
  else launchBridges();

  const sinceTs = Number(new URL(req.url).searchParams.get("since")) || 0;
  let cancelStream = () => {};

  const stream = new ReadableStream({
    start(controller) {
      let alive = true;
      let cleaned = false;
      let unsubscribe = () => {};
      let heartbeat: ReturnType<typeof setInterval> | null = null;
      const cleanup = () => {
        if (cleaned) return;
        cleaned = true;
        alive = false;
        if (heartbeat !== null) clearInterval(heartbeat);
        unsubscribe();
        req.signal.removeEventListener("abort", cleanup);
        try { controller.close(); } catch { /* */ }
      };
      cancelStream = cleanup;
      const safeEnqueue = (chunk: Uint8Array) => {
        if (!alive) return;
        try { controller.enqueue(chunk); } catch { cleanup(); }
      };

      // Queue during replay so events in the window are neither lost nor duplicated.
      let replaying = true;
      const pending: AppEvent[] = [];
      unsubscribe = subscribe((ev) => {
        if (replaying) pending.push(ev);
        else safeEnqueue(sse({ ...ev }));
      });

      const replay = recentSince(sinceTs);
      const replayedTimestamps = new Set(replay.map((ev) => ev.ts));
      for (const ev of replay) safeEnqueue(sse({ ...ev }));
      for (const ev of pending) {
        if (ev.type !== "activity_update" && !replayedTimestamps.has(ev.ts)) {
          safeEnqueue(sse({ ...ev }));
        }
      }
      replaying = false;

      if (!alive) return;
      // Activity is a transient state update, not retained notification history.
      safeEnqueue(sse({ type: "activity_update", active_runs: getActiveRunCount() }));

      heartbeat = setInterval(() => safeEnqueue(enc.encode(": heartbeat\n\n")), 30_000);
      heartbeat.unref?.();

      if (req.signal.aborted) cleanup();
      else req.signal.addEventListener("abort", cleanup);
    },
    cancel() { cancelStream(); },
  });

  return sseResponse(stream, { disableProxyBuffering: false });
}
