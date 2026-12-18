"use client";
import { Avatar } from "./Avatar";
import { Badge } from "./Badge";
import { Button } from "./Button";
import { AlertCircle, Bot, ChevronDown, ChevronRight, Copy, ExternalLink, ScrollText, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { dismissToast, type Toast, useToasts } from "@/lib/ui/toasts";
import { useAppContext } from "@/contexts/AppContext";
import { parseHref } from "@/lib/ui/navigate";
import { buildReport } from "@/lib/ui/error-report";
import { focusLogs } from "@/lib/ui/log-focus";
import { agentGradient } from "@/components/ui/agentGradient";

// Bottom-right stack, max 4 visible. Older toasts beyond that auto-collapse.
const MAX_VISIBLE = 4;

function exitThenDismiss(setExiting: (exiting: boolean) => void, id: Toast["id"]) {
  setExiting(true);
  setTimeout(() => dismissToast(id), 200);
}

export function Toaster() {
  const { state } = useAppContext();
  const toasts = useToasts();
  const visible = toasts.slice(-MAX_VISIBLE);
  const chatPlacement = state.activeTab === "chat";

  return (
    <div
      className="app-toaster fixed z-50 flex flex-col-reverse gap-2 pointer-events-none w-[360px] max-w-[calc(100vw-2rem)]"
      style={chatPlacement
        ? { top: "calc(var(--app-safe-top) + 4rem)" }
        : { bottom: "max(1rem, calc(env(safe-area-inset-bottom) + 0.5rem))" }}
      aria-live="polite"
    >
      {visible.map((t) => <ToastCard key={t.id} toast={t} />)}
    </div>
  );
}

function useToastLifetime(toast: Toast) {
  const [paused, setPaused] = useState(false);
  const [exiting, setExiting] = useState(false);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const remainingRef = useRef<number>(toast.ttl);
  // Lazy init captures mount time without calling Date.now() during render (react-hooks/purity).
  const [startedAt] = useState<number>(() => Date.now());
  const startedRef = useRef<number>(startedAt);

  // Auto-dismiss; hovering pauses and resumes with the remaining duration rather than a fresh ttl.
  useEffect(() => {
    if (toast.ttl <= 0) return;
    if (paused) {
      if (timerRef.current) clearTimeout(timerRef.current);
      remainingRef.current -= Date.now() - startedRef.current;
      return;
    }
    startedRef.current = Date.now();
    timerRef.current = setTimeout(() => exitThenDismiss(setExiting, toast.id), Math.max(remainingRef.current, 0));
    return () => { if (timerRef.current) clearTimeout(timerRef.current); };
  }, [paused, toast.id, toast.ttl, toast.created_at]);

  // A dedupe refresh (same id, new created_at) restarts the countdown with a fresh ttl window.
  useEffect(() => {
    remainingRef.current = toast.ttl;
    startedRef.current = Date.now();
    setExiting(false);
  }, [toast.created_at, toast.ttl]);

  return { paused, setPaused, exiting, close: () => exitThenDismiss(setExiting, toast.id) };
}

function useToastReport(toast: Toast) {
  const [copied, setCopied] = useState(false);

  async function onCopy(e: React.MouseEvent) {
    e.stopPropagation();
    if (!toast.reportInput) return;
    const { body } = await buildReport(toast.reportInput);
    try {
      await navigator.clipboard.writeText(body);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      const win = window.open("", "_blank", "noopener,noreferrer,width=600,height=400");
      if (win) win.document.body.innerText = body;
    }
  }

  async function onReport(e: React.MouseEvent) {
    e.stopPropagation();
    if (!toast.reportInput) return;
    const { url } = await buildReport(toast.reportInput);
    window.open(url, "_blank", "noopener,noreferrer");
  }

  return { copied, onCopy, onReport };
}

function ToastCard({ toast }: { toast: Toast }) {
  const { dispatch } = useAppContext();
  const { paused, setPaused, exiting, close } = useToastLifetime(toast);
  function open() {
    if (toast.href) {
      const parsed = parseHref(toast.href);
      if (parsed.tab) {
        dispatch({ type: "SET_TAB", tab: parsed.tab });
        dispatch({ type: "SET_SELECTION", tab: parsed.tab, itemId: parsed.item ?? null });
      }
      if (parsed.hash && typeof window !== "undefined") {
        window.history.replaceState(null, "", `${window.location.pathname}${window.location.search}#${parsed.hash}`);
        window.dispatchEvent(new HashChangeEvent("hashchange"));
      }
    } else if (toast.thread_id && toast.agent_id) {
      // Land on the exact thread the event happened in, not just the agent's last-active one.
      dispatch({ type: "SELECT_THREAD", threadId: toast.thread_id, agentId: toast.agent_id });
    } else if (toast.agent_id) {
      dispatch({ type: "SET_AGENT", agentId: toast.agent_id });
      dispatch({ type: "SET_TAB", tab: "chat" });
    }
    close();
  }

  const isError = toast.kind === "error";
  const occurrences = toast.occurrences ?? 1;
  const requestId = toast.requestId?.trim() || undefined;
  // Error details (stack + logs + Copy + Report) stop propagation so clicks don't trigger open().
  const hasDetails = isError && (toast.details != null || toast.reportInput != null || requestId !== undefined);
  const [expanded, setExpanded] = useState(false);

  return (
    <div
      onMouseEnter={() => setPaused(true)}
      onMouseLeave={() => setPaused(false)}
      className={`pointer-events-auto group relative rounded-xl border bg-surface-2/95 backdrop-blur shadow-2xl transition-[opacity,transform] duration-200 ${
        exiting ? "opacity-0 translate-x-2" : "opacity-100 translate-x-0"
      } ${isError ? "border-rose-700/60" : "border-border hover:border-border"}`}
    >
      <div className="flex items-start gap-3 px-3 py-2.5">
        <button
          type="button"
          onClick={open}
          aria-label={`Open notification: ${toast.title}`}
          className="control-tap flex min-w-0 flex-1 items-start gap-3 rounded-md text-left focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent"
        >
          <ToastAvatar toast={toast} />
          <span className="flex-1 min-w-0">
            <span className="flex items-center gap-1.5 min-w-0">
              <span className="min-w-0 text-[10px] uppercase tracking-wider text-fg-faint font-semibold truncate">
                {toast.sourceLabel}
              </span>
              {occurrences > 1 && (
                <Badge
                  tone={isError ? "danger" : "neutral"}
                  size="xs"
                  title={`Occurred ${occurrences} times`}
                >
                  ×{occurrences}
                </Badge>
              )}
            </span>
            <span className="block text-sm font-medium text-fg truncate">{toast.title}</span>
            <span className={`block text-xs ${isError ? "text-rose-700 dark:text-rose-300/90" : toast.preview ? "text-fg-muted" : "text-fg-subtle"} line-clamp-2 mt-0.5${toast.preview ? " italic" : ""}`}>
              {toast.preview ? `“${toast.preview}”` : toast.body}
            </span>
            {toast.href ? (
              <span className="block text-[10px] text-accent/80 mt-1">{toast.hrefLabel ?? "Open →"}</span>
            ) : (toast.agent_id || toast.thread_id) ? (
              <span className="block text-[10px] text-accent/80 mt-1">Open chat →</span>
            ) : null}
          </span>
        </button>
        <button
          type="button"
          onClick={(e) => { e.stopPropagation(); close(); }}
          className="control-tap opacity-0 group-hover:opacity-100 pointer-coarse:opacity-100 focus-visible:opacity-100 transition-opacity px-1.5 -mr-1 -mt-0.5 text-fg-faint hover:text-fg"
          aria-label="Dismiss"
        >
          <X size={13} />
        </button>
      </div>
      {hasDetails && (
        <div className="px-3 pb-1">
          <button
            type="button"
            onClick={() => setExpanded((v) => !v)}
            className="control-tap inline-flex items-center gap-1 text-[10px] text-rose-700 dark:text-rose-300/90 hover:text-rose-900 dark:hover:text-rose-200"
            aria-expanded={expanded}
          >
            {expanded ? <ChevronDown size={11} /> : <ChevronRight size={11} />}
            {expanded ? "Show less" : "Read more"}
          </button>
        </div>
      )}
      {hasDetails && expanded && (
        <ToastDetails toast={toast} requestId={requestId} close={close} />
      )}
      {/* Time-remaining sliver; keyed by created_at so a dedupe refresh restarts the animation. */}
      {toast.ttl > 0 && !exiting && (
        <div
          key={toast.created_at}
          className="absolute bottom-0 left-0 right-0 h-[2px] origin-left rounded-bl-xl"
          style={{
            backgroundColor: isError ? "#fb7185" : "#3b82f6",
            animation: paused ? "none" : `jarela-toast-shrink ${toast.ttl}ms linear forwards`,
          }}
        />
      )}
    </div>
  );
}

function ToastDetails({
  toast,
  requestId,
  close,
}: {
  toast: Toast;
  requestId: string | undefined;
  close: () => void;
}) {
  const { dispatch } = useAppContext();
  const { copied, onCopy, onReport } = useToastReport(toast);

  function openLogs(e: React.MouseEvent) {
    e.stopPropagation();
    if (!requestId) return;
    dispatch({ type: "SET_TAB", tab: "settings" });
    dispatch({ type: "SET_SELECTION", tab: "settings", itemId: "logs" });
    focusLogs(requestId);
    close();
  }

  return (
    <div
      className="border-t border-rose-700/30 bg-rose-50/40 dark:bg-rose-950/20 px-3 py-2 space-y-2"
      onClick={(e) => e.stopPropagation()}
    >
      {toast.details && (
        <pre className="text-[10px] leading-snug text-rose-900 dark:text-rose-200/90 max-h-40 overflow-auto whitespace-pre-wrap break-words font-mono bg-surface-3/60 rounded p-2">
          {toast.details}
        </pre>
      )}
      {(requestId !== undefined || toast.reportInput) && (
        <div className="flex flex-wrap items-center gap-2">
          {requestId !== undefined && (
            <Button
              variant="secondary"
              size="xs"
              className="control-tap"
              onClick={openLogs}
              title="Open Settings > Logs for this request"
            >
              <ScrollText size={11} aria-hidden />
              Open logs
            </Button>
          )}
          {toast.reportInput && (
            <>
              <button
                type="button"
                onClick={onCopy}
                className="control-tap inline-flex items-center gap-1 text-[11px] px-2 py-1 rounded-md bg-surface-3 hover:bg-surface-4 text-fg border border-border"
              >
                <Copy size={11} />
                {copied ? "Copied" : "Copy report"}
              </button>
              <Button
                variant="danger"
                size="xs"
                className="control-tap"
                onClick={onReport}
                title="Opens a pre-filled GitHub issue"
              >
                <ExternalLink size={11} />
                Report this issue
              </Button>
            </>
          )}
        </div>
      )}
    </div>
  );
}

function ToastAvatar({ toast }: { toast: Toast }) {
  return toast.agent_id ? (
    <Avatar initial={toast.title} colorClass={`bg-gradient-to-br ${agentGradient(toast.agent_id)}`} size="lg" className="shrink-0" />
  ) : (
    <span className="w-9 h-9 rounded-lg bg-surface-3 flex items-center justify-center shrink-0">
      {toast.kind === "error" ? <AlertCircle size={16} className="text-rose-700 dark:text-rose-400" /> : <Bot size={16} className="text-fg-muted" />}
    </span>
  );
}
