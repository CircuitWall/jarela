"use client";

// Dismissible banner when the running version is behind the published one (/api/v1/update).
// "Update now" applies it, waits for the restarted server, then clears SW + Cache Storage before reloading.

import { useEffect, useRef, useState } from "react";
import { Download, RefreshCw, X } from "lucide-react";
import { readBrowserValue, writeBrowserValue } from "@/lib/ui/browser-store";

type UpdateInfo = {
  channel?: "stable" | "main";
  current: string;
  latest: string | null;
  behind: boolean;
  latestCommit?: { sha: string; date: string | null };
  currentCommit?: string;
};

type ApplyRun = { startedAt: number; lines: string[] };
type ApplyState =
  | { state: "idle" }
  | ({ state: "running" } & ApplyRun)
  | ({ state: "completed"; finishedAt: number; willExitAt: number } & ApplyRun)
  | ({ state: "failed"; finishedAt: number; exitCode: number } & ApplyRun);

type Phase = "preview" | "installing" | "restarting" | "waiting-for-server" | "failed";

const HEADLINES: Record<Exclude<Phase, "preview">, string> = {
  installing: "Installing update…",
  restarting: "Update installed — restarting server…",
  "waiting-for-server": "Waiting for server to come back…",
  failed: "Update failed",
};

const DISMISS_KEY = "jarela:update-banner-dismissed-for";
const POLL_INTERVAL_MS = 1000;
const HEALTH_POLL_INTERVAL_MS = 1500;
const HEALTH_POLL_TIMEOUT_MS = 120_000;

function dismissKeyFor(info: UpdateInfo | null) {
  return info?.channel === "main" && info.latestCommit?.sha
    ? `${info.latest}@${info.latestCommit.sha}`
    : info?.latest;
}

async function bestEffort(task: () => Promise<unknown>) {
  try {
    await task();
  } catch {
    /* best-effort */
  }
}

async function clearCachesAndReload() {
  await bestEffort(async () => {
    if ("serviceWorker" in navigator) {
      const regs = await navigator.serviceWorker.getRegistrations();
      await Promise.all(regs.map((r) => r.unregister()));
    }
  });
  await bestEffort(async () => {
    if ("caches" in window) await Promise.all((await caches.keys()).map((k) => caches.delete(k)));
  });
  // Force a hard navigation that bypasses both the precache and HTTP cache.
  const sep = window.location.search ? "&" : "?";
  const nextUrl = `${window.location.pathname}${window.location.search}${sep}_=${Date.now()}${window.location.hash}`;
  window.history.replaceState(null, "", nextUrl);
  window.location.reload();
}

function useAppUpdate() {
  const [info, setInfo] = useState<UpdateInfo | null>(null);
  const [dismissed, setDismissed] = useState(false);
  const [phase, setPhase] = useState<Phase>("preview");
  const [lines, setLines] = useState<string[]>([]);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const pollTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    let cancelled = false;
    fetch("/api/v1/update")
      .then((r) => r.json())
      .then((j: UpdateInfo) => {
        if (cancelled || !j?.behind || !j.latest) return;
        if (readBrowserValue(DISMISS_KEY) === dismissKeyFor(j)) setDismissed(true);
        setInfo(j);
      })
      .catch(() => {}); // update check is best-effort
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    return () => {
      if (pollTimerRef.current) clearTimeout(pollTimerRef.current);
    };
  }, []);

  function awaitServer() {
    setPhase("waiting-for-server");
    void waitForServerThenReload();
  }

  async function pollApplyStatus() {
    try {
      const r = await fetch("/api/v1/update/apply", { cache: "no-store" });
      if (!r.ok) throw new Error(`status ${r.status}`);
      const s = (await r.json()) as ApplyState;
      if (s.state === "running") {
        setLines(s.lines.slice(-8));
        pollTimerRef.current = setTimeout(pollApplyStatus, POLL_INTERVAL_MS);
      } else if (s.state === "completed") {
        setLines(s.lines.slice(-8));
        setPhase("restarting");
        pollTimerRef.current = setTimeout(awaitServer, Math.max(0, s.willExitAt + 500 - Date.now()));
      } else if (s.state === "failed") {
        setLines(s.lines.slice(-12));
        setPhase("failed");
        setErrorMsg(`Update exited ${s.exitCode}. See log below.`);
      } else {
        awaitServer();
      }
    } catch {
      awaitServer();
    }
  }

  async function waitForServerThenReload() {
    const deadline = Date.now() + HEALTH_POLL_TIMEOUT_MS;
    // Two consecutive healthy probes: a single success can still be the old process shutting down.
    let healthyProbes = 0;
    while (Date.now() < deadline) {
      try {
        const r = await fetch("/api/v1/health", { cache: "no-store" });
        healthyProbes = r.ok ? healthyProbes + 1 : 0;
        if (healthyProbes >= 2) {
          await clearCachesAndReload();
          return;
        }
      } catch {
        healthyProbes = 0;
      }
      await new Promise((res) => setTimeout(res, HEALTH_POLL_INTERVAL_MS));
    }
    setPhase("failed");
    setErrorMsg("Server didn't come back within 2 minutes. Restart it manually then refresh the page.");
  }

  async function applyUpdate() {
    setPhase("installing");
    setErrorMsg(null);
    setLines([]);
    try {
      const r = await fetch("/api/v1/update/apply", {
        method: "POST",
        headers: { "content-type": "application/json" },
      });
      if (!r.ok && r.status !== 409) {
        const detail = (await r.json().catch(() => ({}))) as { error?: string };
        throw new Error(detail.error ?? `apply failed (${r.status})`);
      }
      void pollApplyStatus();
    } catch (e) {
      setPhase("failed");
      setErrorMsg(e instanceof Error ? e.message : String(e));
    }
  }

  function dismiss() {
    const key = dismissKeyFor(info);
    if (key) writeBrowserValue(DISMISS_KEY, key);
    setDismissed(true);
  }

  return { info, dismissed, phase, lines, errorMsg, applyUpdate, dismiss };
}

export function UpdateAvailableBanner() {
  const { info, dismissed, phase, lines, errorMsg, applyUpdate, dismiss } = useAppUpdate();
  if (!info || !info.behind || !info.latest || dismissed) return null;
  const isMain = info.channel === "main";
  const shortRemote = info.latestCommit?.sha?.slice(0, 7);
  const shortLocal = info.currentCommit?.slice(0, 7);

  const headline = phase !== "preview"
    ? HEADLINES[phase]
    : isMain ? "Experimental update available" : "Update available";

  return (
    <div className="pointer-events-auto flex flex-col gap-1 border border-emerald-900/40 rounded-lg bg-emerald-950/60 backdrop-blur px-3 py-2 text-xs text-emerald-800 dark:text-emerald-200">
      <div className="flex items-start gap-2">
        <Download size={14} className="mt-0.5 shrink-0" />
        <div className="flex-1">
          <span className="font-medium">{headline}:</span>{" "}
          {isMain && shortRemote
            ? <>{shortLocal ?? info.current} → {shortRemote} ({info.latest}).</>
            : <>{info.current} → {info.latest}.</>}
          {phase === "preview" && (
            <>
              {" "}
              Click <span className="font-medium">Update now</span> to apply
              automatically, or run <code className="font-mono text-[11px]">jarela update</code>{" "}
              and restart manually.
            </>
          )}
        </div>
        {phase === "preview" && (
          <button
            type="button"
            onClick={applyUpdate}
            className="shrink-0 inline-flex items-center gap-1 rounded bg-emerald-700/40 px-2 py-0.5 text-[11px] font-medium hover:bg-emerald-700/60"
          >
            <RefreshCw size={11} />
            Update now
          </button>
        )}
        {phase !== "preview" && phase !== "failed" && (
          <RefreshCw size={14} className="mt-0.5 shrink-0 animate-spin" aria-hidden />
        )}
        {phase === "preview" && (
          <button
            type="button"
            onClick={dismiss}
            className="shrink-0 rounded p-0.5 hover:bg-emerald-900/40"
            aria-label="Dismiss update notice"
          >
            <X size={14} />
          </button>
        )}
      </div>
      {(lines.length > 0 || errorMsg) && (
        <div className="ml-6 mt-1 max-h-32 overflow-y-auto rounded bg-emerald-950/40 px-2 py-1 font-mono text-[10px] leading-snug text-emerald-100/80">
          {errorMsg && <div className="text-rose-300">{errorMsg}</div>}
          {lines.map((l, i) => <div key={i} className="whitespace-pre-wrap break-all">{l}</div>)}
        </div>
      )}
    </div>
  );
}
