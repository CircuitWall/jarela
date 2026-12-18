"use client";

import { Button } from "@/components/ui/Button";
import { consumePendingLogFocus, subscribeLogFocus } from "@/lib/ui/log-focus";
import { useEffect, useMemo, useRef, useState } from "react";
import { ChevronDown, Download, Filter, Pause, Play, Search, Trash2 } from "lucide-react";

interface LogEntry {
  seq: number;
  ts: number;
  level: "log" | "info" | "warn" | "error";
  text: string;
}

const LEVELS: LogEntry["level"][] = ["log", "info", "warn", "error"];

const LEVEL_BG: Record<LogEntry["level"], string> = {
  log: "bg-fg-faint/15",
  info: "bg-sky-500/15",
  warn: "bg-amber-500/20",
  error: "bg-rose-500/25",
};

const LEVEL_FG: Record<LogEntry["level"], string> = {
  log: "text-fg-faint",
  info: "text-sky-700 dark:text-sky-300",
  warn: "text-amber-700 dark:text-amber-300",
  error: "text-rose-700 dark:text-rose-300",
};

// Matches the server ring so scrollback stays bounded even if the server ring is raised.
const CLIENT_RING_CAP = 2000;

/** Live /api/v1/logs SSE feed; reopening passes `?since=<seq>` so only missed entries replay. */
function useLogPanel() {
  const [entries, setEntries] = useState<LogEntry[]>([]);
  const [paused, setPaused] = useState(false);
  const [autoscroll, setAutoscroll] = useState(true);
  const [search, setSearch] = useState("");
  const [levels, setLevels] = useState<Set<LogEntry["level"]>>(() => new Set(LEVELS));
  const [connected, setConnected] = useState(false);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const lastSeqRef = useRef<number>(0);

  // Ref so the EventSource handler doesn't re-bind on every entry.
  useEffect(() => {
    if (entries.length > 0) lastSeqRef.current = entries[entries.length - 1].seq;
  }, [entries]);

  // Error toasts hand off a request-ID filter through the shared log-focus
  // store: a pending query applies once on mount, live updates while mounted.
  useEffect(() => {
    function applyFocus(query: string): void {
      setSearch(query);
      setPaused(false);
    }
    const pending = consumePendingLogFocus();
    if (pending !== null) applyFocus(pending);
    return subscribeLogFocus(applyFocus);
  }, []);

  // EventSource reconnects natively; reopening after pause resumes from the last seen seq.
  useEffect(() => {
    if (paused) return;
    const since = lastSeqRef.current;
    const url = `/api/v1/logs${since > 0 ? `?since=${since}` : ""}`;
    const es = new EventSource(url);
    let alive = true;

    es.onopen = () => { if (alive) setConnected(true); };
    es.onerror = () => { if (alive) setConnected(false); /* EventSource auto-retries */ };
    es.onmessage = (ev) => {
      let parsed: LogEntry | null = null;
      try { parsed = JSON.parse(ev.data) as LogEntry; } catch { return; }
      if (!parsed || typeof parsed.seq !== "number") return;
      setEntries((prev) => {
        // Drop replayed duplicates.
        if (prev.length > 0 && prev[prev.length - 1].seq >= parsed.seq) return prev;
        const next = prev.length >= CLIENT_RING_CAP ? prev.slice(prev.length - CLIENT_RING_CAP + 1) : prev;
        return [...next, parsed];
      });
    };

    return () => {
      alive = false;
      es.close();
      setConnected(false);
    };
  }, [paused]);

  // When autoscroll is on, every new entry pins the view to the bottom.
  useEffect(() => {
    if (!autoscroll) return;
    const el = scrollRef.current;
    if (!el) return;
    el.scrollTop = el.scrollHeight;
  }, [entries, autoscroll]);

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return entries.filter((e) => {
      if (!levels.has(e.level)) return false;
      if (q && !e.text.toLowerCase().includes(q)) return false;
      return true;
    });
  }, [entries, search, levels]);

  function toggleLevel(level: LogEntry["level"]): void {
    setLevels((prev) => {
      const next = new Set(prev);
      if (next.has(level)) next.delete(level);
      else next.add(level);
      // Keep at least one level so an empty panel never means "everything filtered".
      return next.size === 0 ? prev : next;
    });
  }

  function copyAll(): void {
    if (typeof navigator === "undefined" || !navigator.clipboard) return;
    const text = filtered
      .map((e) => `[${new Date(e.ts).toISOString()}] ${e.level.toUpperCase()} ${e.text}`)
      .join("\n");
    void navigator.clipboard.writeText(text).catch(() => {});
  }

  function clearLocal(): void {
    setEntries([]);
    lastSeqRef.current = 0;
  }

  return {
    entries, paused, setPaused, autoscroll, setAutoscroll, search, setSearch,
    levels, connected, scrollRef, filtered, toggleLevel, copyAll, clearLocal,
  };
}

export function LogsPanel() {
  const {
    entries, paused, setPaused, autoscroll, setAutoscroll, search, setSearch,
    levels, connected, scrollRef, filtered, toggleLevel, copyAll, clearLocal,
  } = useLogPanel();
  return (
    <div className="workspace-gutter flex flex-col h-full min-h-0 py-4">
      <div className="mb-2 flex items-center gap-2 flex-wrap">
        <h2 className="text-sm font-medium text-fg">Server logs</h2>
        <span
          className={`text-[10px] uppercase tracking-wider ${connected ? "text-emerald-600 dark:text-emerald-400" : "text-fg-faint"}`}
          title={connected ? "Streaming live from /api/v1/logs" : "Disconnected — EventSource will auto-reconnect"}
        >
          {connected ? "● live" : paused ? "⏸ paused" : "○ connecting…"}
        </span>
        <span className="text-[10px] text-fg-faint">
          {filtered.length} / {entries.length} entries
        </span>
        <div className="flex-1" />
        <div className="flex items-center gap-1.5">
          {LEVELS.map((level) => (
            <button
              key={level}
              type="button"
              onClick={() => toggleLevel(level)}
              className={`px-2 py-0.5 rounded text-[11px] uppercase tracking-wider border ${
                levels.has(level)
                  ? `${LEVEL_BG[level]} ${LEVEL_FG[level]} border-transparent`
                  : "border-border text-fg-faint hover:bg-surface-2"
              }`}
              title={`Toggle ${level} entries`}
            >
              {level}
            </button>
          ))}
        </div>
        <div className="flex items-center gap-1 text-[11px]">
          <Filter size={12} className="text-fg-faint" aria-hidden />
          <input
            type="text"
            placeholder="grep…"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            className="px-2 py-0.5 rounded border border-border bg-surface text-fg w-32 text-[11px]"
          />
        </div>
        <button
          type="button"
          onClick={() => setAutoscroll((v) => !v)}
          className={`p-1 rounded border border-border ${autoscroll ? "bg-accent/20 text-accent" : "text-fg-faint"}`}
          title={autoscroll ? "Autoscroll on — new entries pin to bottom" : "Autoscroll off — scroll manually"}
        >
          <ChevronDown size={14} />
        </button>
        {[
          { key: "pause", title: paused ? "Resume streaming" : "Pause streaming", onClick: () => setPaused((v) => !v), icon: paused ? <Play size={14} /> : <Pause size={14} /> },
          { key: "copy", title: "Copy filtered entries to clipboard", onClick: copyAll, icon: <Download size={14} /> },
          { key: "clear", title: "Clear locally (server ring keeps the entries)", onClick: clearLocal, icon: <Trash2 size={14} /> },
        ].map(({ key, title, onClick, icon }) => (
          <Button variant="secondary" size="icon" key={key} onClick={onClick} title={title}>
            {icon}
          </Button>
        ))}
      </div>

      <div
        ref={scrollRef}
        className="panel-scrollbar flex-1 min-h-0 overflow-y-auto rounded-md border border-border bg-surface font-mono text-[11px]"
      >
        {filtered.length === 0 ? (
          <div className="p-4 text-center text-fg-faint flex flex-col items-center gap-2">
            <Search size={20} aria-hidden />
            <div>{entries.length === 0 ? "Waiting for log entries…" : "No entries match the current filter."}</div>
          </div>
        ) : (
          <ul className="divide-y divide-border/40">
            {filtered.map((e) => (
              <li
                key={e.seq}
                className={`px-2 py-1 flex gap-2 items-start hover:bg-surface-2/40 ${LEVEL_FG[e.level]}`}
              >
                <span className="shrink-0 text-fg-faint w-[8.5em] tabular-nums">
                  {new Date(e.ts).toISOString().replace("T", " ").slice(11, 23)}
                </span>
                <span className={`shrink-0 px-1.5 rounded text-[10px] uppercase tracking-wider ${LEVEL_BG[e.level]}`}>
                  {e.level}
                </span>
                <span className="flex-1 whitespace-pre-wrap break-all">{e.text}</span>
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}
