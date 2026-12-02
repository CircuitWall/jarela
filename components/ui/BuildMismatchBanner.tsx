"use client";

// Persistent warning surfaced when the running server process reports a
// different build id than the bundle currently installed on disk. The running
// identity is captured once at process boot, so an in-place update or redeploy
// leaves the server on the older build until it restarts. The banner stays
// silent for older/dev servers that do not report identity, and for matching
// ids.

import { useEffect, useState } from "react";
import { RefreshCw } from "lucide-react";
import { fetchHealthDetails } from "@/api/health";

function shortBuildId(buildId: string): string {
  return buildId.slice(0, 8);
}

export function BuildMismatchBanner() {
  const [mismatch, setMismatch] = useState<{
    running: string;
    installed: string;
  } | null>(null);

  useEffect(() => {
    let cancelled = false;
    fetchHealthDetails()
      .then((details) => {
        if (cancelled) return;
        const running = details.build?.build_id;
        const installed = details.build?.installed_build_id;
        // Older servers and dev builds omit identity; matching ids are healthy.
        if (!running || !installed || running === installed) return;
        setMismatch({ running, installed });
      })
      .catch(() => {
        /* health endpoint flakiness shouldn't block the UI */
      });
    return () => {
      cancelled = true;
    };
  }, []);

  if (!mismatch) return null;

  return (
    <div
      role="status"
      aria-live="polite"
      className="pointer-events-auto flex items-start gap-2 rounded-lg border border-border bg-surface px-3 py-2 text-xs text-fg shadow-sm backdrop-blur"
    >
      <RefreshCw size={14} className="mt-0.5 shrink-0" aria-hidden />
      <div className="flex-1">
        <span className="font-medium">Stale build:</span> the server is running
        an older build{" "}
        <code className="font-mono">{shortBuildId(mismatch.running)}</code>, but{" "}
        <code className="font-mono">{shortBuildId(mismatch.installed)}</code> is
        installed on disk. Restart Jarela to load the installed build.
      </div>
    </div>
  );
}
