"use client";
import { Button } from "@/components/ui/Button";
import { agentGradient } from "@/components/ui/agentGradient";
import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ElementType, ReactNode } from "react";
import { AlertTriangle, Bell, Bot, Brain, Check, Clock, Copy, CornerDownRight, Eye, EyeOff, ExternalLink, Link as LinkIcon, Link2, Loader2, MessageCircle, Paperclip, Pause, Play, RotateCcw, ShieldCheck, User, Users, Zap } from "lucide-react";
import type { AgentConfig, AutomationActivityMetadata, ContentPart, Message, RouteDecisionMetadata, UserProfile } from "@/api/types";
import { ToolList } from "@/components/chat/ToolList";
import { ContextUsageBar } from "@/components/chat/ContextUsageBar";
import { StructuredTurnCard, CATEGORY_BADGE, type TurnSection } from "@/components/chat/StructuredTurnCard";
import { CollapseChevron } from "@/components/ui/CollapseChevron";
import { MetaRow } from "@/components/ui/MetaRow";
import { useAppContext } from "@/contexts/AppContext";
import { parseHref } from "@/lib/ui/navigate";
import { formatRoutingDecisionSummary, formatRoutingDuration, humanizeRouteClass } from "@/lib/ui/routing-decision";
import { pushToast } from "@/lib/ui/toasts";
import { parseBridgePrompt, type BridgePromptContext } from "@/lib/bridges/message-role";
import { parseExtensionTurn, type ExtensionTurnContext } from "@/lib/api/extension-turn-prompt";
import { errorMessage } from "@/lib/utils/error";
import { parseVoiceDirectives } from "@/lib/voice/tone";
import { isBrowserTtsAvailable, speakWithBrowser, type BrowserSpeechSession } from "@/lib/voice/tts/browser";
import { plainTextForTts } from "@/lib/voice/tts/text";
import { resolveReplyTtsEngine } from "@/lib/voice/tts/engine";
import { consumeAutoSpeak, subscribeAutoSpeak } from "./auto-speak";
import {
  endVoiceConversation,
  notifyVoiceSpeechEnded,
  notifyVoiceSpeechFailed,
  notifyVoiceSpeechStarted,
} from "./voice-conversation";
import { parseStoredMessageContent, stripDeclaredReferencesFence } from "@/api/message-content";
import "highlight.js/styles/github-dark.css";
import { MarkdownContent, ContentPartView } from "./MessageContent";
import { ThreadScope } from "./ThreadScope";
import { LocalFileAction } from "@/components/ui/LocalFileAction";
import { LinkifiedText } from "@/components/ui/LinkifiedText";
import { isLikelyLocalFileHref } from "@/lib/ui/local-file";
import { USAGE_PROFILES } from "@/lib/agents/usage-profile";

interface ExtractedRef {
  title: string;
  url: string;
}

function extractRefs(text: string): { body: string; refs: ExtractedRef[] } {
  const match = /<refs>([\s\S]*?)<\/refs>/i.exec(text);
  if (!match) return { body: text, refs: [] };
  const inner = match[1];
  const refs: ExtractedRef[] = [];
  for (const m of inner.matchAll(/\[([^\]]+)\]\(([^)]+)\)/g)) {
    const url = m[2].trim();
    if (/^https?:\/\//.test(url) || isLikelyLocalFileHref(url)) refs.push({ title: m[1].trim(), url });
  }
  if (refs.length === 0) {
    for (const line of inner.split("\n")) {
      const u = line.trim().match(/^https?:\/\/\S+/);
      if (u) refs.push({ title: u[0].replace(/^https?:\/\/(www\.)?/, "").slice(0, 60), url: u[0] });
    }
  }
  const body = (text.slice(0, match.index) + text.slice(match.index + match[0].length)).trimEnd();
  return { body, refs };
}

// Page-capture messages; the format is fixed by composeBody in lib/api/page-capture.ts.
interface CapturedContext {
  title: string;
  url: string;
  selector: string | null;
  truncated: boolean;
  originalBytes: number | null;
  body: string;
}

function parseCapturedContext(raw: string): CapturedContext | null {
  if (!raw.startsWith("📎 Captured from ")) return null;
  let title = "";
  let url = "";
  let rest = raw;
  const lm = /^📎 Captured from \[([^\]]+)\]\((https?:\/\/[^)]+)\)\s*\n?/.exec(raw);
  if (lm) { title = lm[1]; url = lm[2]; rest = raw.slice(lm[0].length); }
  else {
    const bm = /^📎 Captured from <(https?:\/\/[^>]+)>\s*\n?/.exec(raw);
    if (!bm) return null;
    url = bm[1]; title = url; rest = raw.slice(bm[0].length);
  }
  const out: CapturedContext = { title, url, selector: null, truncated: false, originalBytes: null, body: "" };
  const sm = /^Element: `([^`]+)`\s*\n?/.exec(rest);
  if (sm) { out.selector = sm[1]; rest = rest.slice(sm[0].length); }
  const tm = /^>\s*⚠[^\n]*?\(original was ([\d,]+) bytes\)[^\n]*\n?/.exec(rest);
  if (tm) {
    out.truncated = true;
    out.originalBytes = Number(tm[1].replace(/,/g, ""));
    rest = rest.slice(tm[0].length);
  }
  out.body = rest.replace(/^\s*\n/, "").replace(/^---\s*\n?/, "").replace(/^\n+/, "");
  return out;
}

function safeHostname(url: string): string {
  try { return new URL(url).hostname; } catch { return url; }
}

function HostLinkChip({ url, label }: { url: string; label: string }) {
  return (
    <a
      href={url}
      target="_blank"
      rel="noopener noreferrer"
      onClick={(e) => e.stopPropagation()}
      className="inline-flex items-center gap-1 underline decoration-dotted hover:decoration-solid truncate max-w-[18rem]"
      title={url}
    >
      <LinkIcon size={9} className="shrink-0" />
      <span className="truncate">{label}</span>
    </a>
  );
}

function SelectorChip({ selector, accent }: { selector: string; accent: boolean }) {
  return (
    <span className={`px-1.5 py-0.5 rounded font-mono ${accent ? "bg-white/15" : "bg-surface-3"}`} title={selector}>
      {selector.length > 36 ? `…${selector.slice(-33)}` : selector}
    </span>
  );
}

function CapturedContextCard({ ctx, accent }: { ctx: CapturedContext; accent: boolean }) {
  const hostname = safeHostname(ctx.url);
  const chips = (
    <>
      <HostLinkChip url={ctx.url} label={hostname} />
      {ctx.selector && <SelectorChip selector={ctx.selector} accent={accent} />}
      {ctx.truncated && (
        <span
          className={`px-1.5 py-0.5 rounded ${accent ? "bg-amber-300/25 text-amber-50" : "bg-amber-900/30 text-amber-300"}`}
          title={ctx.originalBytes ? `Original was ${ctx.originalBytes.toLocaleString()} bytes` : undefined}
        >
          truncated to 100KB
        </span>
      )}
    </>
  );
  const sections: TurnSection[] = ctx.body
    ? [{ label: "Captured content", defaultOpen: false, content: <p className="whitespace-pre-wrap text-[12.5px] leading-relaxed opacity-90">{ctx.body}</p> }]
    : [];
  return (
    <StructuredTurnCard
      categoryKey="page_capture"
      Icon={Paperclip}
      title={ctx.title || hostname}
      titleTooltip={ctx.url}
      chips={chips}
      sections={sections}
      accent={accent}
    />
  );
}

function ContextBlock({ label, text, accent, textCls }: { label: string; text: string; accent: boolean; textCls: string }) {
  return (
    <div>
      <div className={`text-[9.5px] uppercase tracking-wide mb-0.5 ${accent ? "text-white/55" : "text-fg-faint"}`}>{label}</div>
      <p className={`whitespace-pre-wrap leading-relaxed ${textCls}`}>{text}</p>
    </div>
  );
}

// Browser-extension turn; the prompt format lives in lib/api/extension-turn-prompt.
function ExtensionTurnCard({ ctx, accent }: { ctx: ExtensionTurnContext; accent: boolean }) {
  const hostname = ctx.url ? safeHostname(ctx.url) : null;
  const chips = (ctx.url || ctx.selector || ctx.selectedText) ? (
    <>
      {ctx.url && hostname && <HostLinkChip url={ctx.url} label={ctx.title || hostname} />}
      {ctx.selector && <SelectorChip selector={ctx.selector} accent={accent} />}
      {ctx.selectedText && (
        <span className={`px-1.5 py-0.5 rounded ${accent ? "bg-white/15" : "bg-surface-3"}`}>
          {`${ctx.selectedText.length.toLocaleString()} chars selected`}
        </span>
      )}
    </>
  ) : null;

  const sections: TurnSection[] = [];
  if (ctx.instruction) {
    sections.push({ label: "Instruction", defaultOpen: false, content: <MarkdownContent text={ctx.instruction} /> });
  }
  if (ctx.selectedText || ctx.pageContext) {
    sections.push({
      label: "Context",
      defaultOpen: false,
      content: (
        <div className="flex flex-col gap-2">
          {ctx.selectedText && <ContextBlock label="Selected" text={ctx.selectedText} accent={accent} textCls="text-[12.5px] opacity-90" />}
          {ctx.pageContext && <ContextBlock label="Page" text={ctx.pageContext} accent={accent} textCls="text-[12px] opacity-80" />}
        </div>
      ),
    });
  }

  return <StructuredTurnCard categoryKey="extension" Icon={Zap} title={ctx.actionLabel} chips={chips} sections={sections} accent={accent} />;
}

const AUTOMATION_ACTIVITY_SOURCE = {
  scheduled_task: { label: "Scheduled task", Icon: Clock },
  watcher: { label: "Watcher", Icon: Eye },
  bridge: { label: "Bridge", Icon: MessageCircle },
} satisfies Record<AutomationActivityMetadata["source_kind"], { label: string; Icon: ElementType }>;

const AUTOMATION_ACTIVITY_STATUS = {
  queued: { copy: "Queued", cls: "border-violet-500/30 bg-violet-500/10 text-violet-700 dark:text-violet-300" },
  checking: { copy: "Checking…", cls: "border-sky-500/30 bg-sky-500/10 text-sky-700 dark:text-sky-300" },
  action: { copy: "Action taken", cls: "border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300" },
  no_action: { copy: "No action needed", cls: "border-border/50 bg-surface-2/60 text-fg-muted" },
  needs_approval: { copy: "Needs approval", cls: "border-amber-500/30 bg-amber-500/10 text-amber-700 dark:text-amber-300" },
  failed: { copy: "Failed", cls: "border-rose-500/30 bg-rose-500/10 text-rose-700 dark:text-rose-300" },
  cancelled: { copy: "Cancelled", cls: "border-slate-500/30 bg-slate-500/10 text-slate-600 dark:text-slate-300" },
  system_cancelled: { copy: "Cancelled by system", cls: "border-amber-500/30 bg-amber-500/10 text-amber-700 dark:text-amber-300" },
  expired: { copy: "Expired", cls: "border-orange-500/30 bg-orange-500/10 text-orange-700 dark:text-orange-300" },
  complete: { copy: "Complete", cls: "border-border/50 bg-surface-2/60 text-fg-muted" },
} as const;

function activityStatus(activity: AutomationActivityMetadata) {
  const statusKey = activity.state === "complete" ? (activity.disposition ?? "complete") : activity.state;
  // A system stop (restart, shutdown) is not the user dismissing the check.
  if (statusKey === "cancelled" && activity.cancel_actor === "system") return AUTOMATION_ACTIVITY_STATUS.system_cancelled;
  return AUTOMATION_ACTIVITY_STATUS[statusKey];
}

function shortTime(value: string): string {
  return new Date(value).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
}

function AutomationActivityRow({ activity }: { activity: AutomationActivityMetadata }) {
  const [open, setOpen] = useState(false);
  const { label: sourceLabel, Icon: SourceIcon } = AUTOMATION_ACTIVITY_SOURCE[activity.source_kind];
  const status = activityStatus(activity);
  const details = ([
    ["Detail", activity.detail],
    ["Preview", activity.preview],
    ["Cancelled by", activity.cancel_reason],
    ["Error", activity.error],
  ] satisfies Array<[string, string | null | undefined]>).filter((item): item is [string, string] => !!item[1]);
  const timeLabel = Number.isNaN(new Date(activity.last_at).getTime()) ? null : shortTime(activity.last_at);
  const occurrenceLabel = activity.disposition === "no_action" && activity.occurrence_count > 1
    ? `${activity.occurrence_count} checks`
    : null;

  return (
    <div className="mb-1.5 flex w-full justify-center px-9" role="status" aria-atomic="true">
      <div className={`max-w-full rounded-md border px-2 py-1 text-[11px] ${status.cls}`}>
        <div className="flex min-w-0 items-center justify-center gap-1.5">
          <SourceIcon size={11} className="shrink-0" aria-hidden />
          <span className="shrink-0 font-medium">{sourceLabel}</span>
          <span aria-hidden>·</span>
          <span className="truncate font-medium" title={activity.label}>{activity.label}</span>
          <span aria-hidden>·</span>
          <span className="shrink-0">{status.copy}</span>
          {occurrenceLabel ? <span className="shrink-0 opacity-70">· {occurrenceLabel}</span> : null}
          {timeLabel ? <time dateTime={activity.last_at} className="shrink-0 opacity-60">· {timeLabel}</time> : null}
          {details.length > 0 ? (
            <button
              type="button"
              onClick={() => setOpen((value) => !value)}
              className="ml-0.5 inline-flex shrink-0 items-center rounded p-0.5 hover:bg-black/5 dark:hover:bg-white/10"
              aria-label={open ? "Hide automation activity details" : "Show automation activity details"}
              aria-expanded={open}
            >
              <CollapseChevron open={open} size={10} />
            </button>
          ) : null}
        </div>
        {open ? (
          <div className="mt-1.5 border-t border-current/15 pt-1.5">
            {details.map(([label, value]) => (
              <div key={label} className="flex gap-1.5 whitespace-pre-wrap break-words">
                <span className="shrink-0 font-medium opacity-70">{label}:</span>
                <span className={label === "Error" ? "text-rose-700 dark:text-rose-300" : "text-fg-muted"}>{value}</span>
              </div>
            ))}
          </div>
        ) : null}
      </div>
    </div>
  );
}

function AttachedActivityHeader({ activity }: { activity: AutomationActivityMetadata }) {
  return (
    <div className="mb-2 rounded-md border border-border/50 bg-surface-2/50 px-2 py-1.5 text-[11px] text-fg-muted">
      <div className="flex flex-wrap items-center gap-1.5" role="status">
        <span className="font-medium">{AUTOMATION_ACTIVITY_SOURCE[activity.source_kind].label}</span>
        <span aria-hidden>·</span>
        <span className="truncate" title={activity.label}>{activity.label}</span>
        <span aria-hidden>·</span>
        <span>{activityStatus(activity).copy}</span>
        {activity.occurrence_count > 1 ? <span className="opacity-70">· {activity.occurrence_count} checks</span> : null}
      </div>
      {activity.detail ? (
        <details className="mt-1 border-t border-border/40 pt-1">
          <summary className="cursor-pointer text-[10px] uppercase tracking-wide text-fg-faint">Trigger</summary>
          <div className="mt-1 whitespace-pre-wrap break-words text-fg-muted">{activity.detail}</div>
        </details>
      ) : null}
    </div>
  );
}

function CategorySourceBadge({ category }: { category: string }) {
  const def = CATEGORY_BADGE[category];
  if (!def) return null;
  const { label, Icon, cls } = def;
  return (
    <div className={`inline-flex items-center gap-1 px-1.5 py-0.5 rounded-full border text-[10px] font-medium mb-1.5 self-start ${cls}`}>
      <Icon size={9} className="shrink-0" />
      <span>{label} reply</span>
    </div>
  );
}

// Auto-collapses content taller than `threshold` (ResizeObserver-measured, any content type).
function CollapsibleLong({ children, threshold = 480, accent, streaming = false, defaultOpen = false }: {
  children: ReactNode;
  threshold?: number;
  accent: boolean;
  streaming?: boolean;
  defaultOpen?: boolean;
}) {
  const innerRef = useRef<HTMLDivElement>(null);
  const [overflows, setOverflows] = useState(false);
  const [open, setOpen] = useState(defaultOpen);
  // Latched once the user is "actively reading" (fit on first measure, streamed, or latest);
  // growing past the threshold or remounting must then not snap it closed.
  const firstFitRef = useRef(defaultOpen);
  const wasStreamingRef = useRef(false);
  if (streaming) wasStreamingRef.current = true;

  useEffect(() => {
    const el = innerRef.current;
    if (!el) return;
    const check = () => {
      const over = el.scrollHeight > threshold + 24;
      setOverflows(over);
      if (!firstFitRef.current && (!over || wasStreamingRef.current || defaultOpen)) {
        firstFitRef.current = true;
        setOpen(true);
      }
    };
    check();
    const ro = new ResizeObserver(check);
    ro.observe(el);
    return () => ro.disconnect();
  }, [threshold, defaultOpen]);

  const collapsed = overflows && !open;

  return (
    <div className="flex flex-col min-w-0">
      <div
        ref={innerRef}
        className={collapsed ? "relative overflow-hidden min-w-0" : "min-w-0"}
        style={collapsed ? { maxHeight: threshold } : undefined}
      >
        {children}
        {collapsed && (
          <div className={`pointer-events-none absolute inset-x-0 bottom-0 h-16 bg-gradient-to-t ${accent ? "from-black/30" : "from-surface-1/90"} to-transparent`} />
        )}
      </div>
      {overflows && (
        <button
          type="button"
          onClick={() => setOpen((v) => !v)}
          className={`mt-1.5 self-start inline-flex items-center gap-1 text-[11px] ${accent ? "text-white/85 hover:text-white" : "text-fg-faint hover:text-fg-muted"}`}
          aria-expanded={open}
        >
          <CollapseChevron open={open} size={10} />
          {open ? "Show less" : "Show more"}
        </button>
      )}
    </div>
  );
}

type RetryHandler = (text: string, attachments: ContentPart[], messageId?: string) => void;

type Props = {
  message: Message | { role: "assistant"; content: string; streaming?: boolean };
  attachedActivity?: AutomationActivityMetadata;
  agentConfig?: AgentConfig | null;
  userProfile?: UserProfile | null;
  showAvatar?: boolean;
  threadId?: string | null;
  showToolEvents?: boolean;
  showDiagnostics?: boolean;
  // Thread-level fallback for rows whose usage snapshot predates context_window_tokens.
  contextWindowTokens?: number | null;
  // The just-streamed latest turn must not auto-collapse when its persisted row mounts.
  isLatest?: boolean;
  // Hidden for category-tagged (automation) messages; replaying them as a prompt is wrong.
  onRetry?: RetryHandler;
};

type BubbleMessage = Props["message"];

function Avatar({ src, alt, initial, initialCls, Fallback }: {
  src?: string | null;
  alt: string;
  initial?: string;
  initialCls: string;
  Fallback: ElementType;
}) {
  if (src) {
    // eslint-disable-next-line @next/next/no-img-element
    return <img src={src} alt={alt} className="w-7 h-7 rounded-lg object-cover" />;
  }
  if (initial !== undefined) {
    return (
      <div className={`w-7 h-7 rounded-lg ${initialCls} flex items-center justify-center text-xs font-bold text-white select-none`}>
        {initial.charAt(0).toUpperCase()}
      </div>
    );
  }
  return (
    <div className="w-7 h-7 rounded-lg bg-surface-3 flex items-center justify-center">
      <Fallback size={13} className="text-fg-faint" />
    </div>
  );
}

function AgentAvatar({ config }: { config?: AgentConfig | null }) {
  return (
    <Avatar
      src={config?.icon}
      alt={config?.name ?? ""}
      initial={config ? config.name : undefined}
      initialCls={config ? `bg-gradient-to-br ${agentGradient(config.id)}` : ""}
      Fallback={Bot}
    />
  );
}

function UserAvatar({ profile }: { profile?: UserProfile | null }) {
  return <Avatar src={profile?.icon} alt={profile?.name || "You"} initial={profile?.name || undefined} initialCls="bg-accent" Fallback={User} />;
}

const SILENT_TRIGGER_RE = /\n+\[SILENT_TRIGGER\][^\n]*(?:\n(?!\n).*)*$/;
const WATCHER_HEADER_RE = /^Watcher\s+"([^"]*)"\s+detected a change\.\s*\n+Tool:\s*([^\n]+)\s*\nArgs:\s*([\s\S]*?)\n+---\s*Diff[^\n]*---\s*\n([\s\S]*?)\n\n([\s\S]*)$/;

type TriggerCardData =
  | { kind: "scheduled_task"; prompt: string; silent: boolean }
  | { kind: "watcher"; label: string; tool: string; args: string; diff: string; directive: string; silent: boolean };

// Strips the `[SILENT_TRIGGER] …` envelope runTriggerAgent appends in silent mode.
function stripSilentEnvelope(text: string): { text: string; silent: boolean } {
  const m = SILENT_TRIGGER_RE.exec(text);
  if (!m) return { text, silent: false };
  return { text: text.slice(0, m.index).trimEnd(), silent: true };
}

function parseTriggerMessage(category: string | null | undefined, raw: string): TriggerCardData | null {
  if (category !== "scheduled_task" && category !== "watcher") return null;
  const { text, silent } = stripSilentEnvelope(raw);
  if (category === "scheduled_task") return { kind: "scheduled_task", prompt: text, silent };
  const m = WATCHER_HEADER_RE.exec(text);
  if (!m) return null;
  return { kind: "watcher", label: m[1], tool: m[2].trim(), args: m[3].trim(), diff: m[4].trim(), directive: m[5].trim(), silent };
}

const PILL = "px-1.5 py-0.5 rounded-full bg-white/15 text-[9.5px]";
const DIFF_PRE = "m-0 px-2 py-1.5 rounded bg-black/25 text-[11px] leading-snug whitespace-pre-wrap break-words text-white/90 overflow-auto";

// Scheduled-task and watcher prompts (ADR-0027/ADR-0032).
function TriggerMessageCard({ data }: { data: TriggerCardData }) {
  const scheduled = data.kind === "scheduled_task";
  const chips = (data.kind === "watcher" || data.silent) ? (
    <>
      {data.kind === "watcher" && <span className={`${PILL} uppercase tracking-wide shrink-0`}>{data.tool}</span>}
      {data.silent && (
        <span className={`flex items-center gap-1 ${PILL} uppercase tracking-wide shrink-0`} title="Silent trigger: reply only if material">
          <EyeOff size={9} />
          silent
        </span>
      )}
    </>
  ) : null;

  const sections: TurnSection[] = [
    { label: scheduled ? "Prompt" : "Directive", defaultOpen: true, content: <MarkdownContent text={scheduled ? data.prompt : data.directive} /> },
  ];
  if (data.kind === "watcher" && (data.args || data.diff)) {
    sections.push({
      label: "Change context",
      defaultOpen: false,
      content: (
        <div className="flex flex-col gap-1">
          {data.args && <pre className={`${DIFF_PRE} max-h-72`}>{data.args}</pre>}
          {data.diff && <pre className={`${DIFF_PRE} max-h-96`}>{data.diff}</pre>}
        </div>
      ),
    });
  }

  return (
    <StructuredTurnCard
      categoryKey={data.kind}
      Icon={scheduled ? Clock : Eye}
      title={data.kind === "watcher" ? `Watcher: ${data.label || "(unnamed)"}` : "Scheduled task"}
      chips={chips}
      sections={sections}
      accent={true}
    />
  );
}

function bridgeRoleLabel(ctx: BridgePromptContext): string {
  if (ctx.role === "system" || ctx.role === "device") return ctx.role;
  return ctx.isGroup ? "group" : "dm";
}

function BridgeMessageCard({ ctx, activity }: { ctx: BridgePromptContext; activity?: AutomationActivityMetadata }) {
  const showChat = ctx.isGroup && ctx.chatName && ctx.chatName !== ctx.senderName;
  const chips = (
    <>
      <span className={`${PILL} uppercase tracking-wide shrink-0`}>{bridgeRoleLabel(ctx)}</span>
      {activity ? (
        <span className={`inline-flex items-center gap-1 ${PILL} shrink-0`}>
          {activityStatus(activity).copy}
          {activity.occurrence_count > 1 ? ` · ${activity.occurrence_count} checks` : ""}
        </span>
      ) : null}
      {ctx.chatLink ? (
        <a
          href={ctx.chatLink}
          target="_blank"
          rel="noopener noreferrer"
          className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-full bg-white/15 hover:bg-white/25 text-[9.5px] shrink-0"
          title={`Open this chat (${ctx.chatLink})`}
        >
          <ExternalLink size={9} />
          open chat
        </a>
      ) : null}
    </>
  );
  const sections: TurnSection[] = [{
    label: "Message",
    defaultOpen: true,
    hint: ctx.body ? undefined : "(empty)",
    content: ctx.body ? <MarkdownContent text={ctx.body} /> : <p className="text-[12px] italic text-white/65">(empty message)</p>,
  }];
  return (
    <StructuredTurnCard
      categoryKey="bridge"
      Icon={ctx.role === "system" ? Bell : ctx.isGroup ? Users : MessageCircle}
      title={showChat ? `${ctx.senderName} in ${ctx.chatName}` : ctx.senderName}
      titleTooltip={ctx.senderJid}
      chips={chips}
      sections={sections}
      accent={true}
    />
  );
}

function plural(count: number, one: string, many = `${one}s`): string {
  return `${count} ${count === 1 ? one : many}`;
}

function Disclosure({ label, buttonCls, title, ariaExpanded = true, children }: {
  label: ReactNode;
  buttonCls: string;
  title?: string;
  ariaExpanded?: boolean;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  return (
    <div className="mt-1.5">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        className={`inline-flex items-center gap-1 text-[11px] ${buttonCls}`}
        title={title}
        aria-expanded={ariaExpanded ? open : undefined}
      >
        <CollapseChevron open={open} size={10} />
        {label}
      </button>
      {open && children}
    </div>
  );
}

const SOURCE_LINK_CLS = "text-sky-700 dark:text-sky-400 hover:underline truncate inline-block max-w-full align-middle";

function SourceLink({ href, label }: { href: string; label: string }) {
  const isMemory = href.startsWith("memory://");
  if (!isMemory && isLikelyLocalFileHref(href)) {
    return <LocalFileAction href={href} className={SOURCE_LINK_CLS} title={href}>{label}</LocalFileAction>;
  }
  const external = !isMemory && parseHref(href).external;
  return (
    <a
      href={isMemory ? "#" : href}
      target={external ? "_blank" : undefined}
      rel={external ? "noopener noreferrer" : undefined}
      onClick={isMemory ? (e) => e.preventDefault() : undefined}
      className={SOURCE_LINK_CLS}
      title={href}
    >
      {label}
    </a>
  );
}

function ReferencesPanel({ sources }: { sources: ReadonlyArray<{ n: number; label: string; href: string }> }) {
  return (
    <Disclosure
      buttonCls="text-fg-faint hover:text-fg-muted transition-colors"
      label={<><LinkIcon size={10} /><span>{plural(sources.length, "reference")}</span></>}
    >
      <ol className="mt-1 space-y-0.5 pl-4 list-none">
        {sources.map((s) => (
          <li key={s.n} className="text-[11px] flex items-start gap-1.5">
            <span className="text-fg-faint tabular-nums shrink-0 w-5 text-right">[{s.n}]</span>
            <SourceLink href={s.href} label={s.label} />
          </li>
        ))}
      </ol>
    </Disclosure>
  );
}

type Impact = "high" | "med" | "low";
type CitationClaim = { text?: string; link: string | null; verified: boolean; reason?: string; impact?: Impact };

const IMPACT_BADGE: Record<Impact, string> = {
  high: "bg-warn/15 text-warn",
  med: "bg-fg-subtle/15 text-fg-subtle",
  low: "bg-fg-faint/10 text-fg-faint",
};

function citationTrigger(claims: ReadonlyArray<CitationClaim>, uncitedHigh: number): string {
  const total = claims.length;
  const totalUncited = claims.filter((c) => !c.verified).length;
  if (uncitedHigh > 0) return `${uncitedHigh} high-impact claim${uncitedHigh === 1 ? "" : "s"} uncited`;
  if (totalUncited > 0) return `${totalUncited} of ${total} claim${total === 1 ? "" : "s"} uncited`;
  return `${total} claim${total === 1 ? "" : "s"} cited`;
}

function CitationsSummary({ claims, checkerModel }: { claims: ReadonlyArray<CitationClaim>; checkerModel: string }) {
  const buckets: Record<Impact, CitationClaim[]> = { high: [], med: [], low: [] };
  for (const c of claims) buckets[c.impact === "high" || c.impact === "low" ? c.impact : "med"].push(c);
  const allCited = claims.every((c) => c.verified);

  return (
    <Disclosure
      buttonCls={`transition-colors ${allCited ? "text-fg-faint hover:text-fg-muted" : "text-warn hover:opacity-80"}`}
      title={checkerModel ? `Citations checked by ${checkerModel}` : undefined}
      label={<span>{citationTrigger(claims, buckets.high.filter((c) => !c.verified).length)}</span>}
    >
      <div className="mt-1 pl-4 space-y-2">
        {(["high", "med", "low"] as const).map((bucket) => buckets[bucket].length === 0 ? null : (
          <ul key={bucket} className="space-y-0.5">
            {buckets[bucket].map((c, i) => (
              <li key={`${bucket}-${i}`} className={`text-[11px] flex items-start gap-1.5 ${c.verified ? "text-fg-subtle" : "text-warn"}`}>
                <span className="shrink-0">{c.verified ? "✓" : "⚠"}</span>
                <span className={`text-[9px] uppercase tracking-wider px-1 py-px rounded ${IMPACT_BADGE[bucket]} shrink-0`}>{bucket}</span>
                <span className="min-w-0 flex-1">
                  <span>{c.text ?? "(claim)"}</span>
                  {c.link && <span className="ml-1 text-fg-faint truncate inline-block max-w-[60ch] align-middle">— {c.link}</span>}
                  {!c.verified && c.reason && <span className="block text-[10px] text-fg-faint italic mt-px">{c.reason}</span>}
                </span>
              </li>
            ))}
          </ul>
        ))}
      </div>
    </Disclosure>
  );
}

// ADR-0064 — visible signal that redacted values stayed on the device.
function RedactionShield({ summary }: { summary: ReadonlyArray<{ type_hint: string; count: number }> }) {
  const total = summary.reduce((acc, e) => acc + e.count, 0);
  return (
    <Disclosure
      buttonCls="text-emerald-700 dark:text-emerald-400/85 hover:opacity-80 transition-colors"
      title="Sensitive values were replaced with placeholders before being sent to the LLM. Real values stayed on this device."
      label={<><ShieldCheck size={11} /><span>{plural(total, "value")} held back from LLM</span></>}
    >
      <div className="mt-1 pl-4">
        <ul className="space-y-0.5">
          {summary.map((e, i) => (
            <li key={`${e.type_hint}-${i}`} className="text-[11px] text-fg-muted">
              <span className="tabular-nums">{e.count}</span>
              {" × "}
              <span className="font-mono opacity-85">{e.type_hint}</span>
            </li>
          ))}
        </ul>
        <div className="mt-1 text-[10px] text-fg-faint italic">
          Real values stay on this device. Add patterns at <span className="font-mono">~/.jarela/redaction-patterns.json</span>.
        </div>
      </div>
    </Disclosure>
  );
}

// Counts only — never the recalled content itself.
function MemoryRecallBadge({ memoryHits, messageHits }: { memoryHits: number; messageHits: number }) {
  if (memoryHits + messageHits <= 0) return null;
  const parts = [
    memoryHits > 0 ? plural(memoryHits, "memory", "memories") : null,
    messageHits > 0 ? `${messageHits} past ${messageHits === 1 ? "message" : "messages"}` : null,
  ].filter(Boolean);
  return (
    <MetaRow accent="neutral" title="The agent's automatic memory recall pass surfaced these before drafting this reply.">
      <Brain size={10} />
      <span className="truncate">Recalled {parts.join(" · ")}</span>
    </MetaRow>
  );
}

function routingRows(decision: RouteDecisionMetadata): Array<[string, ReactNode, boolean]> {
  const rows: Array<[string, ReactNode, boolean] | false | null | undefined | "" | 0> = [
    ["source", decision.source, true],
    decision.route_class && ["class", humanizeRouteClass(decision.route_class), false],
    decision.policy && ["policy", decision.policy, true],
    typeof decision.duration_ms === "number" && decision.duration_ms > 0 && ["latency", formatRoutingDuration(decision.duration_ms), true],
    typeof decision.retry_count === "number" && decision.retry_count > 0 && ["retries", decision.retry_count, true],
  ];
  return rows.filter((row): row is [string, ReactNode, boolean] => !!row);
}

function RoutingDecisionSummary({ decision }: { decision: RouteDecisionMetadata }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="flex flex-col items-start gap-0.5">
      <MetaRow accent="sky" onClick={() => setOpen((v) => !v)} expanded={open} title={decision.reason}>
        <CollapseChevron open={open} size={9} />
        <Zap size={10} />
        <span className="truncate max-w-[24rem] text-left">{formatRoutingDecisionSummary(decision)}</span>
      </MetaRow>
      {open && (
        <div className="ml-2 mt-1 rounded border border-border/60 bg-surface-2/70 px-2.5 py-2 space-y-1 text-[11px] text-fg-muted">
          {routingRows(decision).map(([label, value, mono]) => (
            <div key={label}>
              <span className="text-fg-faint">{label}:</span>{" "}
              <span className={mono ? "font-mono" : undefined}>{value}</span>
            </div>
          ))}
          {decision.terminal && (
            <div>
              <span className="text-fg-faint">result:</span>{" "}
              <span className="font-mono">{decision.terminal}</span>
              {decision.error_code ? <span className="text-fg-faint"> · {decision.error_code}</span> : null}
            </div>
          )}
          {Array.isArray(decision.candidates) && decision.candidates.length > 0 && (
            <div>
              <span className="text-fg-faint">candidates:</span>{" "}
              <span>{decision.candidates.join(", ")}</span>
            </div>
          )}
          <div className="italic text-fg-faint">{decision.reason}</div>
        </div>
      )}
    </div>
  );
}

const REF_LINK_CLS = "text-sky-700 dark:text-sky-400 hover:text-sky-700 dark:hover:text-sky-300 hover:underline truncate inline-block max-w-full align-middle";

function RefsFooter({ refs }: { refs: ExtractedRef[] }) {
  return (
    <Disclosure
      ariaExpanded={false}
      buttonCls="text-fg-faint hover:text-fg-muted transition-colors"
      label={<><LinkIcon size={10} /><span>{plural(refs.length, "reference")}</span></>}
    >
      <ul className="mt-1 space-y-0.5 pl-4">
        {refs.map((r, i) => (
          <li key={`${i}-${r.url}`} className="text-[11px]">
            {isLikelyLocalFileHref(r.url) ? (
              <LocalFileAction href={r.url} className={REF_LINK_CLS} title={r.url}>{r.title || r.url}</LocalFileAction>
            ) : (
              <a href={r.url} target="_blank" rel="noopener noreferrer" className={REF_LINK_CLS} title={r.url}>{r.title || r.url}</a>
            )}
          </li>
        ))}
      </ul>
    </Disclosure>
  );
}

function hasImageAttachment(content: string | ContentPart[]): boolean {
  return Array.isArray(content) && content.some((part) => part.type === "image" || part.type === "image_ref");
}

function messageTextForCopy(content: string | ContentPart[]): string {
  if (typeof content === "string") return content;
  return content.map((part) => {
    if (part.type === "text") return part.text;
    if (part.type === "file") return `[File: ${part.name}]`;
    if (part.type === "image" || part.type === "image_ref") return `[Image: ${part.media_type}]`;
    return "";
  }).filter(Boolean).join("\n\n");
}

const BUBBLE_WIDTH = {
  assistant: "flex-1 items-start",
  image: "max-w-[calc(100%-2.25rem)] sm:max-w-[92%] md:max-w-[86%] items-end",
  user: "max-w-[calc(100%-2.25rem)] sm:max-w-[75%] items-end",
};

// Memoized: ChatView re-renders on every streamed delta; props are pure data with
// stable identity for unchanged rows, so shallow equality is enough.
export const MessageBubble = memo(function MessageBubble({ message, attachedActivity, agentConfig, userProfile, showAvatar = true, threadId = null, showToolEvents = true, showDiagnostics, contextWindowTokens = null, isLatest = false, onRetry }: Props) {
  const diagnosticsVisible = showDiagnostics ?? !USAGE_PROFILES[agentConfig?.usage_profile ?? "custom"].compactChat;
  const { dispatch } = useAppContext();
  const isUser = message.role === "user";
  const streaming = "streaming" in message && message.streaming;
  const transcriptStatus = "transcript_status" in message ? message.transcript_status : undefined;
  const statusReason = "status_reason" in message ? message.status_reason : null;
  const parsed = useMemo(() => parseStoredMessageContent(message.content), [message.content]);
  const messageId = "id" in message ? message.id : null;
  const containsImageAttachment = hasImageAttachment(parsed);

  const actions = useMessageActions({ dispatch, messageId, threadId, message, isUser, onRetry, streaming, parsed });
  const voice = useMessageVoice({ isUser, agentConfig, message, streaming, messageId });
  const references = useMessageReferences({ isUser, parsed, streaming, message });

  const createdAt = "created_at" in message ? message.created_at : null;
  const timeLabel = createdAt ? shortTime(createdAt) : null;

  if (references.automationActivity) return <AutomationActivityRow activity={references.automationActivity} />;

  // ADR-0069 — `run_error` marker rows for turns that failed without content.
  if (actions.category === "run_error" && !isUser) {
    return <MessageFailureRow parsed={parsed} statusReason={statusReason} timeLabel={timeLabel} />;
  }

  return (
    <div className={`group flex ${isUser ? "flex-row-reverse" : "flex-row"} gap-2 mb-1.5 items-end`}>
      <div className="shrink-0 w-7">
        {showAvatar && (isUser ? <UserAvatar profile={userProfile} /> : <AgentAvatar config={agentConfig} />)}
      </div>

      <div className={`flex flex-col min-w-0 ${BUBBLE_WIDTH[!isUser ? "assistant" : containsImageAttachment ? "image" : "user"]}`}>
        <MessageActionBar {...actions} {...voice} timeLabel={timeLabel} messageId={messageId} isUser={isUser} streaming={streaming} />
        <div
          className={`rounded-2xl ${containsImageAttachment ? "p-1.5" : "px-4 py-3"} text-sm leading-relaxed max-w-full overflow-hidden ${isUser ? "glass-bubble-accent text-white rounded-br-sm" : "glass-bubble text-fg rounded-bl-sm"}`}
        >
          {attachedActivity && !isUser ? <AttachedActivityHeader activity={attachedActivity} /> : null}
          <MessageBodyContent
            {...references}
            parsed={parsed}
            isUser={isUser}
            category={actions.category}
            attachedActivity={attachedActivity}
            handleInAppLink={actions.handleInAppLink}
            threadId={threadId}
            streaming={streaming}
            isLatest={isLatest}
          />
          {diagnosticsVisible && !isUser && !streaming && "usage" in message && message.usage && (contextWindowTokens ?? message.usage.context_window_tokens) ? (
            <div className="-mx-4 -mb-3 mt-3">
              <ContextUsageBar usage={message.usage} fallbackContextWindow={contextWindowTokens ?? 0} />
            </div>
          ) : null}
        </div>
        <ThreadScope threadId={threadId}>
          <MessageStatusAndDiagnostics
            {...references}
            isUser={isUser}
            streaming={streaming}
            transcriptStatus={transcriptStatus}
            statusReason={statusReason}
            message={message}
            diagnosticsVisible={diagnosticsVisible}
            showToolEvents={showToolEvents}
          />
        </ThreadScope>
      </div>
    </div>
  );
});

function copyWithToast(text: string, threadId: string | null, title: string, body: string, ttl: number, onCopied?: () => void) {
  void navigator.clipboard.writeText(text).then(() => {
    onCopied?.();
    pushToast({ kind: "success", source: "system", sourceLabel: "Chat", title, body, agent_id: null, thread_id: threadId, ttl });
  }).catch(console.error);
}

function useMessageActions({ dispatch, messageId, threadId, message, isUser, onRetry, streaming, parsed }: {
  dispatch: ReturnType<typeof useAppContext>["dispatch"];
  messageId: string | null;
  threadId: string | null;
  message: BubbleMessage;
  isUser: boolean;
  onRetry: RetryHandler | undefined;
  streaming: boolean | undefined;
  parsed: string | ContentPart[];
}) {
  const handleInAppLink = useCallback((href: string) => {
    const p = parseHref(href);
    // thread+agent is a SELECT_THREAD intent: AppShell must set both atomically.
    if (p.thread && p.agent) {
      dispatch({ type: "SELECT_THREAD", threadId: p.thread, agentId: p.agent });
    } else if (p.tab) {
      dispatch({ type: "SET_TAB", tab: p.tab });
      dispatch({ type: "SET_SELECTION", tab: p.tab, itemId: p.item ?? null });
    }
    if (p.hash && typeof window !== "undefined") {
      const samePath = `${window.location.pathname}${window.location.search}`;
      // Force a hashchange even when the hash is unchanged so repeat clicks scroll again.
      if (window.location.hash === `#${p.hash}`) window.history.replaceState(null, "", samePath);
      window.history.replaceState(null, "", `${samePath}#${p.hash}`);
      window.dispatchEvent(new HashChangeEvent("hashchange"));
    }
  }, [dispatch]);

  const copyLink = useCallback(() => {
    if (!messageId || typeof window === "undefined") return;
    const qs = threadId ? new URLSearchParams({ thread: threadId }).toString() : "";
    const url = `${window.location.origin}/${qs ? `?${qs}` : ""}#msg-${messageId}`;
    copyWithToast(url, threadId, "Link copied", "Paste anywhere to jump back to this message.", 2200);
  }, [messageId, threadId]);

  const category = "category" in message ? message.category : null;
  const retryMessageId = "id" in message ? message.id : undefined;
  const canRetry = isUser && !category && !!onRetry && !streaming;
  const handleRetry = useCallback(() => {
    if (!onRetry) return;
    if (typeof parsed === "string") return onRetry(parsed, [], retryMessageId);
    let text = "";
    const atts: ContentPart[] = [];
    for (const part of parsed) {
      if (part.type === "text" && !text) text = part.text;
      else atts.push(part);
    }
    onRetry(text, atts, retryMessageId);
  }, [onRetry, parsed, retryMessageId]);

  const [copiedMessage, setCopiedMessage] = useState(false);
  const copyMessage = useCallback(() => {
    const text = messageTextForCopy(parsed);
    if (!text) return;
    copyWithToast(text, threadId, "Message copied", "Copied message content to clipboard.", 2000, () => {
      setCopiedMessage(true);
      setTimeout(() => setCopiedMessage(false), 1200);
    });
  }, [parsed, threadId]);

  return { handleInAppLink, copyLink, category, canRetry, handleRetry, copiedMessage, copyMessage };
}

type AudioPlaybackState = "idle" | "loading" | "playing" | "paused" | "error";

/** A second press on the speaker toggles the clip instead of re-synthesizing. */
function toggleBrowserSession(session: BrowserSpeechSession, playing: boolean): AudioPlaybackState {
  if (playing) {
    session.pause();
    return "paused";
  }
  session.resume();
  return "playing";
}

/** Starts a fresh OS-voice clip. False when this browser cannot synthesize. */
function startBrowserClip({ speakable, style, voice, auto, messageId, sessionRef, setAudioState, setAudioError }: {
  speakable: string;
  style: string | null;
  voice: string | null;
  auto: boolean;
  messageId: string | null;
  sessionRef: { current: BrowserSpeechSession | null };
  setAudioState: (state: AudioPlaybackState) => void;
  setAudioError: (error: string | null) => void;
}): boolean {
  setAudioError(null);
  setAudioState("loading");
  const session = speakWithBrowser(speakable, {
    onStart: () => setAudioState("playing"),
    onEnd: () => {
      sessionRef.current = null;
      setAudioState("idle");
      if (messageId) notifyVoiceSpeechEnded(messageId);
    },
    onError: (error) => {
      sessionRef.current = null;
      setAudioError(error);
      setAudioState("error");
      if (messageId) notifyVoiceSpeechFailed(messageId);
    },
  }, { voice, style });
  if (!session) return false;
  sessionRef.current = session;
  if (auto && messageId) {
    notifyVoiceSpeechStarted(messageId, () => {
      session.cancel();
      sessionRef.current = null;
      setAudioState("idle");
    });
  }
  return true;
}

async function fetchTtsAudio(agentId: string, text: string, style: string | null): Promise<Blob> {
  const res = await fetch("/api/v1/voice/tts", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ agent_id: agentId, text, ...(style ? { style } : {}) }),
  });
  if (!res.ok) {
    const body = await res.json().catch(() => ({} as { error?: string }));
    throw new Error(body.error ?? `HTTP ${res.status}`);
  }
  return res.blob();
}

function useMessageVoice({ isUser, agentConfig, message, streaming, messageId }: {
  isUser: boolean;
  agentConfig: AgentConfig | null | undefined;
  message: BubbleMessage;
  streaming: boolean | undefined;
  messageId: string | null;
}) {
  const voiceEnabled = !isUser && !!agentConfig?.voice_enabled;
  const ttsAbleText = !isUser ? plainTextForTts(message.content) : "";
  const ttsEngine = resolveReplyTtsEngine(agentConfig?.voice_stt_engine);
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const audioUrlRef = useRef<string | null>(null);
  const browserSpeechRef = useRef<BrowserSpeechSession | null>(null);
  const [audioState, setAudioState] = useState<AudioPlaybackState>("idle");
  const [audioError, setAudioError] = useState<string | null>(null);

  const releaseAudio = useCallback(() => {
    notifyVoiceSpeechFailed(messageId ?? "");
    browserSpeechRef.current?.cancel();
    browserSpeechRef.current = null;
    const a = audioRef.current;
    if (a) {
      try { a.pause(); } catch { /* ignore */ }
      a.src = "";
      audioRef.current = null;
    }
    if (audioUrlRef.current) {
      URL.revokeObjectURL(audioUrlRef.current);
      audioUrlRef.current = null;
    }
  }, [messageId]);

  useEffect(() => () => releaseAudio(), [releaseAudio]);

  const speak = useCallback(async (auto = false) => {
    if (!voiceEnabled || !agentConfig || streaming) return;
    const fail = (err: unknown) => {
      setAudioError(errorMessage(err));
      setAudioState("error");
    };
    // `[[tone: …]]` steers delivery as the TTS style; browser voices ignore it.
    const { text: speakable, style } = parseVoiceDirectives(ttsAbleText);
    if (!speakable.trim()) {
      if (auto) endVoiceConversation();
      return;
    }

    if (ttsEngine === "browser" && isBrowserTtsAvailable()) {
      const current = browserSpeechRef.current;
      if (current) {
        setAudioState(toggleBrowserSession(current, audioState === "playing"));
        if (audioState === "playing") endVoiceConversation();
        return;
      }
      const voice = agentConfig.voice_browser_voice ?? null;
      if (startBrowserClip({ speakable, style, voice, auto, messageId, sessionRef: browserSpeechRef, setAudioState, setAudioError })) return;
      // No speech synthesis in this browser: fall through to Gemini TTS.
    }

    if (audioRef.current && audioUrlRef.current) {
      if (audioState === "playing") {
        audioRef.current.pause();
        setAudioState("paused");
        endVoiceConversation();
      } else {
        try { await audioRef.current.play(); setAudioState("playing"); }
        catch (err) { fail(err); }
      }
      return;
    }
    setAudioError(null);
    setAudioState("loading");
    try {
      const url = URL.createObjectURL(await fetchTtsAudio(agentConfig.id, speakable, style));
      audioUrlRef.current = url;
      const audio = new Audio(url);
      audio.onended = () => {
        setAudioState("idle");
        if (messageId) notifyVoiceSpeechEnded(messageId);
      };
      audio.onpause = () => setAudioState((s) => (s === "playing" ? "paused" : s));
      audio.onerror = () => {
        setAudioState("error");
        setAudioError("playback failed");
        if (messageId) notifyVoiceSpeechFailed(messageId);
      };
      audioRef.current = audio;
      await audio.play();
      setAudioState("playing");
      if (auto && messageId) {
        notifyVoiceSpeechStarted(messageId, () => {
          try { audio.pause(); } catch { /* ignore */ }
          setAudioState("paused");
        });
      }
    } catch (err) {
      fail(err);
      if (auto) {
        if (messageId) notifyVoiceSpeechFailed(messageId);
        else endVoiceConversation();
      }
    }
  }, [voiceEnabled, agentConfig, streaming, ttsAbleText, audioState, ttsEngine, messageId]);

  useEffect(() => {
    // A request arriving during the finalize frame stays parked and is consumed here.
    if (!voiceEnabled || !messageId || streaming) return;
    if (consumeAutoSpeak(messageId)) void speak(true);
    return subscribeAutoSpeak((id) => {
      if (id !== messageId) return false;
      void speak(true);
      return true;
    });
  }, [voiceEnabled, messageId, streaming, speak]);

  return { voiceEnabled, ttsAbleText, audioState, audioError, speak };
}

type MessageMetadata = {
  citations?: { checker_model?: string; claims?: CitationClaim[]; unverified_links?: string[]; sources?: Array<{ n: number; label: string; href: string }> };
  redaction_summary?: Array<{ type_hint: string; count: number }>;
  routing?: RouteDecisionMetadata;
  memory_recall?: { memory_hits: number; message_hits: number };
  automation_activity?: AutomationActivityMetadata;
};

function renderedBody(isUser: boolean, parsed: string | ContentPart[], streaming: boolean | undefined) {
  if (isUser || typeof parsed !== "string") return { refs: [], renderedString: null };
  // While streaming, extract refs only once the closing tag has arrived to avoid flicker.
  const { body, refs } = !streaming || /<\/refs>/i.test(parsed) ? extractRefs(parsed) : { body: parsed, refs: [] };
  // Hide the trailing ```jarela-references fence the streaming buffer still carries.
  return { refs, renderedString: body ? stripDeclaredReferencesFence(body) : body };
}

function useMessageReferences({ isUser, parsed, streaming, message }: {
  isUser: boolean;
  parsed: string | ContentPart[];
  streaming: boolean | undefined;
  message: BubbleMessage;
}) {
  const { refs, renderedString } = renderedBody(isUser, parsed, streaming);
  const meta: MessageMetadata | null | undefined = !isUser && "metadata" in message ? message.metadata as MessageMetadata | null | undefined : null;
  const citations = meta?.citations ?? null;
  const unverifiedLinks = useMemo<ReadonlySet<string> | undefined>(
    () => citations?.unverified_links?.length ? new Set(citations.unverified_links) : undefined,
    [citations],
  );
  const sourceManifest = useMemo<ReadonlyMap<number, { href: string; label: string }> | undefined>(() => {
    if (!citations?.sources?.length) return undefined;
    return new Map(citations.sources.map((s) => [s.n, { href: s.href, label: s.label }]));
  }, [citations]);

  return {
    refs,
    renderedString,
    citations,
    redactionSummary: meta?.redaction_summary ?? null,
    routingDecision: meta?.routing ?? null,
    memoryRecall: meta?.memory_recall ?? null,
    automationActivity: meta?.automation_activity ?? null,
    unverifiedLinks,
    sourceManifest,
  };
}

type MessageReferences = ReturnType<typeof useMessageReferences>;

function MessageActionBar({ timeLabel, messageId, isUser, copyLink, copyMessage, copiedMessage, canRetry, handleRetry, voiceEnabled, streaming, ttsAbleText, speak, audioState, audioError }: ReturnType<typeof useMessageActions> & ReturnType<typeof useMessageVoice> & {
  timeLabel: string | null;
  messageId: string | null;
  isUser: boolean;
  streaming: boolean | undefined;
}) {
  if (!timeLabel && !messageId) return null;
  return (
    <div className={`flex items-center gap-1 mb-0.5 px-1 opacity-0 group-hover:opacity-100 pointer-coarse:opacity-100 transition-opacity ${isUser ? "flex-row-reverse" : ""}`}>
      {timeLabel && <span className="text-[10px] text-fg-faint" aria-hidden>{timeLabel}</span>}
      {messageId && (
        <Button
          variant="ghost"
          size="icon"
          onClick={copyLink}
          title="Copy link to this message"
          aria-label="Copy link to this message"
        >
          <Link2 size={11} />
        </Button>
      )}
      <Button
        variant="ghost"
        size="icon"
        onClick={copyMessage}
        title={copiedMessage ? "Copied" : "Copy message text"}
        aria-label="Copy message text"
      >
        {copiedMessage ? <Check size={11} /> : <Copy size={11} />}
      </Button>
      {canRetry && (
        <Button
          variant="ghost"
          size="icon"
          onClick={handleRetry}
          title="Resend this prompt as a new turn"
          aria-label="Resend this prompt as a new turn"
        >
          <RotateCcw size={11} />
        </Button>
      )}
      {voiceEnabled && !streaming && ttsAbleText.trim() && (
        <button
          onClick={() => void speak()}
          className={`p-0.5 rounded ${audioState === "error" ? "text-rose-500" : "text-fg-faint hover:text-fg"}`}
          title={audioError ?? (audioState === "playing" ? "Pause" : audioState === "loading" ? "Loading…" : "Play voice")}
          aria-label={audioState === "playing" ? "Pause voice" : "Play voice"}
          disabled={audioState === "loading"}
        >
          {audioState === "loading" ? <Loader2 size={11} className="animate-spin" />
            : audioState === "playing" ? <Pause size={11} />
              : <Play size={11} />}
        </button>
      )}
    </div>
  );
}

type BodyProps = Pick<MessageReferences, "renderedString" | "unverifiedLinks" | "sourceManifest"> & {
  parsed: string | ContentPart[];
  isUser: boolean;
  category: string | null | undefined;
  attachedActivity: AutomationActivityMetadata | undefined;
  handleInAppLink: (href: string) => void;
  threadId: string | null;
  streaming: boolean | undefined;
  isLatest: boolean;
};

function UserTextBody({ text, category, attachedActivity, handleInAppLink, threadId }: Pick<BodyProps, "category" | "attachedActivity" | "handleInAppLink" | "threadId"> & { text: string }) {
  const trigger = parseTriggerMessage(category, text);
  if (trigger) return <TriggerMessageCard data={trigger} />;
  const bridge = parseBridgePrompt(text);
  if (bridge) return <BridgeMessageCard ctx={bridge} activity={attachedActivity} />;
  const ext = parseExtensionTurn(text);
  if (ext) return <ExtensionTurnCard ctx={ext} accent={true} />;
  const ctx = parseCapturedContext(text);
  if (ctx) return <CapturedContextCard ctx={ctx} accent={true} />;
  return (
    <CollapsibleLong accent={true}>
      <MarkdownContent text={text} onInAppLink={handleInAppLink} threadId={threadId} />
    </CollapsibleLong>
  );
}

function PartsBody({ parts, isUser, attachedActivity, handleInAppLink, threadId, unverifiedLinks, sourceManifest }: Omit<BodyProps, "parsed"> & { parts: ContentPart[] }) {
  // Bridge messages with attachments carry the bracketed header in their first text part.
  const firstText = isUser && parts[0]?.type === "text" && typeof parts[0].text === "string" ? parts[0].text : null;
  const bridge = firstText ? parseBridgePrompt(firstText) : null;
  if (bridge) {
    return (
      <>
        <BridgeMessageCard ctx={bridge} activity={attachedActivity} />
        {parts.slice(1).map((part, i) => (
          <ContentPartView key={i + 1} part={part} isUser={isUser} onInAppLink={handleInAppLink} threadId={threadId} />
        ))}
      </>
    );
  }
  return parts.map((part, i) => (
    <ContentPartView
      key={i}
      part={part}
      isUser={isUser}
      onInAppLink={handleInAppLink}
      unverifiedLinks={unverifiedLinks}
      sourceManifest={sourceManifest}
      threadId={threadId}
    />
  ));
}

function MessageBodyContent(props: BodyProps) {
  const { parsed, isUser, category, handleInAppLink, threadId, streaming, isLatest, renderedString, unverifiedLinks, sourceManifest } = props;
  if (typeof parsed !== "string") {
    return (
      <div className="flex flex-col gap-1.5">
        <PartsBody {...props} parts={parsed} />
        {streaming && <span className="jarela-stream-caret" aria-hidden="true" />}
      </div>
    );
  }
  if (isUser) return <UserTextBody {...props} text={parsed} />;
  return (
    <div className="flex flex-col">
      {category && <CategorySourceBadge category={category} />}
      <CollapsibleLong accent={false} streaming={streaming} defaultOpen={isLatest}>
        <MarkdownContent
          text={renderedString ?? parsed}
          streaming={streaming}
          onInAppLink={handleInAppLink}
          unverifiedLinks={unverifiedLinks}
          sourceManifest={sourceManifest}
          threadId={threadId}
        />
      </CollapsibleLong>
    </div>
  );
}

const TRANSCRIPT_STATUS = {
  in_progress: { Icon: Loader2, iconCls: "animate-spin", label: "Response in progress" },
  interrupted: { Icon: Pause, iconCls: undefined, label: "Response interrupted" },
  failed: { Icon: AlertTriangle, iconCls: undefined, label: "Response failed" },
};

const PENDING_STATUS = {
  pending: { Icon: Clock, label: "Sending…" },
  steering: { Icon: CornerDownRight, label: "Steering…" },
  steering_uncertain: { Icon: AlertTriangle, label: "Delivery uncertain" },
};

function TranscriptStatusRow({ status, reason }: { status: keyof typeof TRANSCRIPT_STATUS; reason: string | null | undefined }) {
  const { Icon, iconCls, label } = TRANSCRIPT_STATUS[status];
  return (
    <div role="status" className={`flex items-center gap-1 text-xs px-1 mt-1 ${status === "failed" ? "text-rose-700 dark:text-rose-300" : "text-fg-faint"}`}>
      <Icon size={11} className={iconCls} />
      <span>{label}</span>
      {reason && <span className="break-words">· <LinkifiedText text={reason} /></span>}
    </div>
  );
}

function MessageStatusAndDiagnostics({ isUser, streaming, transcriptStatus, statusReason, message, diagnosticsVisible, routingDecision, memoryRecall, showToolEvents, citations, redactionSummary, refs }: MessageReferences & {
  isUser: boolean;
  streaming: boolean | undefined;
  transcriptStatus: "failed" | "in_progress" | "completed" | "interrupted" | undefined;
  statusReason: string | null | undefined;
  message: BubbleMessage;
  diagnosticsVisible: boolean;
  showToolEvents: boolean;
}) {
  const status = isUser && "status" in message ? message.status : null;
  const pending = status === "pending" || status === "steering" || status === "steering_uncertain" ? PENDING_STATUS[status] : null;
  const toolEvents = !isUser && !streaming && "tool_events" in message && Array.isArray(message.tool_events) && message.tool_events.length > 0 ? message.tool_events : null;
  return (
    <>
      {!isUser && !streaming && transcriptStatus && transcriptStatus !== "completed" && (
        <TranscriptStatusRow status={transcriptStatus} reason={statusReason} />
      )}
      {pending && (
        <span className="flex items-center gap-1 text-xs opacity-50 px-1 self-end">
          <pending.Icon size={10} />
          {pending.label}
        </span>
      )}
      {(toolEvents || (diagnosticsVisible && (routingDecision || memoryRecall))) && (
        <div className="mt-1 flex w-full min-w-0 flex-col items-start gap-1">
          {toolEvents && <ToolList events={toolEvents} errorsOnly={!diagnosticsVisible || !showToolEvents} />}
          {diagnosticsVisible && routingDecision && <RoutingDecisionSummary decision={routingDecision} />}
          {diagnosticsVisible && memoryRecall && (
            <MemoryRecallBadge memoryHits={memoryRecall.memory_hits} messageHits={memoryRecall.message_hits} />
          )}
        </div>
      )}
      {citations && Array.isArray(citations.sources) && citations.sources.length > 0 && <ReferencesPanel sources={citations.sources} />}
      {citations && Array.isArray(citations.claims) && citations.claims.length > 0 && (
        <CitationsSummary claims={citations.claims} checkerModel={citations.checker_model ?? ""} />
      )}
      {redactionSummary && redactionSummary.length > 0 && <RedactionShield summary={redactionSummary} />}
      {refs.length > 0 && <RefsFooter refs={refs} />}
    </>
  );
}

function MessageFailureRow({ parsed, statusReason, timeLabel }: {
  parsed: string | ContentPart[];
  statusReason: string | null | undefined;
  timeLabel: string | null;
}) {
  const text = typeof parsed === "string" ? parsed : parsed.map((p) => (p.type === "text" ? p.text : "")).join(" ").trim();
  const detail = text || statusReason;
  return (
    <div className="flex flex-row gap-2 mb-1.5 items-start ml-9">
      <div
        role="status"
        className="flex items-start gap-1.5 rounded-md border border-rose-500/30 bg-rose-500/10 px-2 py-1 text-[11px] text-rose-800 dark:text-rose-200 max-w-full"
      >
        <AlertTriangle size={11} className="mt-0.5 shrink-0" />
        <div className="min-w-0">
          <span className="font-medium">Run failed</span>
          {detail ? <span className="ml-1 opacity-80 break-words">· {detail}</span> : null}
          {timeLabel ? <span className="ml-1 opacity-60">· {timeLabel}</span> : null}
        </div>
      </div>
    </div>
  );
}
