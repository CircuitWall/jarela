"use client";
import { memo, useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { CSSProperties, Dispatch, JSX, MouseEvent, PointerEvent, RefObject, SetStateAction, UIEvent } from "react";
import { Brain, Hourglass, X, ArrowDown, Eye, EyeOff } from "lucide-react";
import type { AgentConfig, AutomationActivityMetadata, ContentPart, Message, SummaryTopicSegment, UserProfile, WarmChannelSummary } from "@/api/types";
import { ToolList, type ToolEvent } from "./ToolList";
import { MessageBubble } from "./MessageBubble";
import { ContextBoundaryDivider, WarmSummaryCard } from "./ContextBoundary";
import { WorkflowStepRetryContext, workflowStepRetryMessage, type WorkflowStepRetryRequest } from "./workflow-step-retry";
import { MESSAGE_FILTER_KEYS, type MessageFilterKey } from "@/hooks/useMessageFilters";
import { CollapseChevron } from "@/components/ui/CollapseChevron";
import { useLiveSpeech } from "./use-live-speech";
import { MetaRow } from "@/components/ui/MetaRow";
import { StatusDot } from "@/components/ui/StatusDot";
import { Dialog } from "@/components/ui/Dialog";
import { USAGE_PROFILES } from "@/lib/agents/usage-profile";

interface QueuedMessageView {
  id: string;
  text: string;
  attachmentCount: number;
}

interface SteeredSegment {
  id: string;
  content: string;
}

type Ref<T> = RefObject<T | null>;
type SetState<T> = Dispatch<SetStateAction<T>>;
type Filters = Record<MessageFilterKey, boolean>;

interface Props {
  bottomOverlayHeight?: number;
  threadId?: string | null;
  messages: Message[];
  steeredSegments?: SteeredSegment[];
  agentConfig?: AgentConfig | null;
  userProfile?: UserProfile | null;
  streamingContent?: string;
  thinkingContent?: string;
  toolEvents?: ToolEvent[];
  hasMore?: boolean;
  loadingMore?: boolean;
  loadingMessages?: boolean;
  onLoadMore?: () => void;
  queuedMessages?: QueuedMessageView[];
  onRemoveQueued?: (id: string) => void;
  // ADR-0042 — explicit context boundary state; the timestamp is display-only.
  hotSinceSeq?: number | null;
  warmSummary?: string | null;
  warmSummaryBeforeSeq?: number | null;
  warmSummaryComputedAt?: string | null;
  warmSummarySourceMessages?: number | null;
  warmSummarySourceChars?: number | null;
  warmSummaryTopics?: SummaryTopicSegment[] | null;
  /** Automation-channel recaps committed at the current boundary. */
  warmChannelSummaries?: WarmChannelSummary[];
  warmSummaryPending?: boolean;
  /** An automatic compaction is summarising earlier messages right now. */
  compactionPending?: boolean;
  onSetContextPin?: (hot_since_seq: number | null) => void;
  streaming?: boolean;
  contextWindowTokens?: number | null;
  onRetryMessage?: (text: string, attachments: ContentPart[], messageId?: string) => void;
  // ADR-0044 — filter state is lifted to ChatView; defaults to all-shown.
  filters?: Filters;
  hideInternalOperations?: boolean;
  onToggleFilter?: (key: MessageFilterKey) => void;
  onResetFilters?: () => void;
}

const ALL_FILTERS_SHOWN = Object.fromEntries(MESSAGE_FILTER_KEYS.map((k) => [k, true])) as Filters;
const NO_CHANNEL_SUMMARIES: WarmChannelSummary[] = [];
const NOOP = () => { };

export function MessageList({ bottomOverlayHeight = 0, threadId, messages, steeredSegments, agentConfig, userProfile, streamingContent, thinkingContent, toolEvents, hasMore, loadingMore, loadingMessages = false, onLoadMore, queuedMessages, onRemoveQueued, hotSinceSeq, warmSummary, warmSummaryBeforeSeq, warmSummaryComputedAt, warmSummarySourceMessages, warmSummarySourceChars, warmSummaryTopics, warmChannelSummaries = NO_CHANNEL_SUMMARIES, warmSummaryPending = false, compactionPending = false, onSetContextPin, streaming, contextWindowTokens, onRetryMessage, filters = ALL_FILTERS_SHOWN, hideInternalOperations = false, onToggleFilter: toggle = NOOP, onResetFilters: reset = NOOP }: Props) {
  const hostRef = useRef<HTMLDivElement>(null);
  const maskRegionRef = useRef<HTMLDivElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);

  const visibility = useMessageVisibility({ threadId, reset, hideInternalOperations, agentConfig, streamingContent, thinkingContent, toolEvents, streaming, messages, onRetryMessage, filters });
  const { compactChat, showDiagnostics, summaryPopoverOpen, setSummaryPopoverOpen, hasStreamingContent, displayMessages, retryWorkflowStep, visibleMessages } = visibility;

  const historyRows = useHistoryRows({ visibleMessages, steeredSegments, threadId, agentConfig, userProfile, filters, hideInternalOperations, showDiagnostics, contextWindowTokens, hasStreamingContent, onRetryMessage });

  const hiddenCount = displayMessages.length - visibleMessages.length;
  const hasTopControls = visibleMessages.length > 0 || compactChat;
  const controls = useMessageControls(hasTopControls);
  const { topControlsRef, topControlsHeight } = controls;
  const effectiveHotSinceSeq = hotSinceSeq ?? null;
  const hasContextPin = effectiveHotSinceSeq !== null;

  const scroll = useScrollTracking({ displayMessages, streamingContent });

  const focus = useConversationFocus({ scrollRef, visibleMessages, effectiveHotSinceSeq, maskRegionRef, topControlsRef, bottomOverlayHeight, atBottomRef: scroll.atBottomRef, hostRef, streaming, onSetContextPin, setSummaryPopoverOpen, warmSummary, warmSummaryBeforeSeq });
  const { dragMaskRef, updateBoundaryMask } = focus;

  const handleScroll = useScrollAnchors({ ...scroll, scrollRef, displayMessages, streamingContent, updateBoundaryMask, loadingMore, messages, hasMore, onLoadMore, effectiveHotSinceSeq });

  const { scrollToBottom, scrollToBoundaryLine } = useTranscriptNavigation({ ...scroll, scrollRef, displayMessages, effectiveHotSinceSeq });

  const overlayStyle: CSSProperties & { "--chat-controls-height": string } = {
    "--chat-controls-height": `${bottomOverlayHeight}px`,
  };
  const scrollPaddingTop = `calc(3rem + var(--app-safe-top) + ${hasTopControls ? topControlsHeight : 0}px + 1rem)`;
  const warm = { warmSummary, warmSummaryBeforeSeq, warmSummaryComputedAt, warmSummarySourceMessages, warmSummarySourceChars, warmSummaryTopics, warmChannelSummaries, warmSummaryPending, hasMore, streaming, onSetContextPin };

  return (
    <WorkflowStepRetryContext.Provider value={retryWorkflowStep}>
      <div ref={hostRef} className="flex-1 flex flex-col min-h-0 relative" style={overlayStyle}>
        <MessageFilterControls
          {...visibility}
          {...controls}
          hiddenCount={hiddenCount}
          agentConfig={agentConfig}
          filters={filters}
          toggle={toggle}
          onSetContextPin={onSetContextPin}
          scrollToBoundaryLine={scrollToBoundaryLine}
          hasContextPin={hasContextPin}
        />
        <div ref={maskRegionRef} className="relative isolate flex-1 min-h-0 overflow-hidden">
          <div
            ref={scrollRef}
            onScroll={handleScroll}
            className="workspace-gutter chat-message-scroll flex-1 h-full overflow-y-auto overflow-x-hidden panel-scrollbar"
            style={{
              // The viewport extends behind both overlays so history stays visible through the frost.
              paddingTop: scrollPaddingTop,
              paddingBottom: "calc(var(--chat-controls-height) + 1rem)",
              scrollPaddingTop,
              scrollPaddingBottom: "calc(var(--chat-controls-height) + 1rem)",
            }}
          >
            {hasMore && (
              <div className="text-center py-1.5 text-[11px] text-fg-faint select-none">
                {loadingMore ? "Loading earlier messages…" : "Scroll up for earlier messages"}
              </div>
            )}
            {compactionPending && (
              <div className="my-2 flex items-center justify-center gap-2 rounded-lg border border-border bg-surface-2/70 px-3 py-1.5 text-[11px] text-fg-faint select-none">
                <StatusDot tone="accent" size="sm" pulse />
                <span>Summarising earlier messages… this turn still sees the full history.</span>
              </div>
            )}
            <TranscriptEmptyState
              loadingMessages={loadingMessages}
              displayMessages={displayMessages}
              streamingContent={streamingContent}
              streaming={streaming}
              visibleMessages={visibleMessages}
              hiddenCount={hiddenCount}
              reset={reset}
            />
            <FocusedHistoryRows {...focus.boundaryProps} {...warm} visibleMessages={visibleMessages} historyRows={historyRows} />
            <LiveTurnActivity
              thinkingContent={thinkingContent}
              streamingContent={streamingContent}
              toolEvents={toolEvents}
              filters={hideInternalOperations || !showDiagnostics ? { ...filters, tool_use: false, thinking: false } : filters}
              threadId={threadId ?? null}
              agentConfig={agentConfig ?? null}
              showStreamingAvatar={visibleMessages.length === 0 || visibleMessages[visibleMessages.length - 1].role !== "assistant"}
              streaming={streaming}
            />
            {queuedMessages && queuedMessages.length > 0 && (
              <div className="flex flex-col gap-1 mt-2 mb-1">
                {queuedMessages.map((q) => (
                  <QueuedBubble key={q.id} item={q} onRemove={onRemoveQueued} />
                ))}
              </div>
            )}
          </div>

          <WarmHistoryMask dragMaskRef={dragMaskRef} />
        </div>
        <FocusDragOverlay {...focus.overlayProps} showScrollButton={scroll.showScrollButton} scrollToBottom={scrollToBottom} />
        <FocusSummaryDialog {...focus.summaryProps} {...warm} summaryPopoverOpen={summaryPopoverOpen} setSummaryPopoverOpen={setSummaryPopoverOpen} />
        <FocusMoveDialog {...focus.moveProps} />
      </div>
    </WorkflowStepRetryContext.Provider>
  );
}

// ADR-0044 — filter keys that also scope the model's context; the rest are display-only.
const CHANNEL_SCOPED_FILTER_KEYS = new Set<MessageFilterKey>(["scheduled_task", "watcher", "bridge"]);
const PROGRAMMATIC_SCROLL_LOCK_MS = 1500;

const CHIP_LABELS: Record<MessageFilterKey, string> = {
  scheduled_task: "scheduled",
  watcher: "watcher",
  bridge: "bridge",
  extension: "extension",
  page_capture: "captures",
  synthetic: "system",
  tool_use: "tools",
  thinking: "thinking",
};

function LiveTurnActivity({ thinkingContent, streamingContent, toolEvents, filters, threadId, agentConfig, showStreamingAvatar, streaming }: {
  thinkingContent?: string;
  streamingContent?: string;
  toolEvents?: ToolEvent[];
  filters: Filters;
  threadId: string | null;
  agentConfig: AgentConfig | null;
  showStreamingAvatar: boolean;
  streaming?: boolean;
}) {
  useLiveSpeech({ content: streamingContent, streaming: !!streaming, agentConfig });
  const showThinking = !!thinkingContent && filters.thinking;
  const hasTools = !!toolEvents?.length;
  const showTools = hasTools && filters.tool_use;
  const showDots = !!streaming && !showThinking && !streamingContent && !showTools;
  if (!showThinking && !streamingContent && !hasTools && !showDots) return null;
  return (
    <div data-testid="live-turn-activity" className="mt-1 flex w-full min-w-0 flex-col gap-1">
      {showDots && <div className="min-w-0 pl-9"><ThinkingDots /></div>}
      {showThinking && <div className="min-w-0 pl-9"><ThinkingLine text={thinkingContent} /></div>}
      {streamingContent && (
        <StreamingBubble content={streamingContent} threadId={threadId} agentConfig={agentConfig} showAvatar={showStreamingAvatar} />
      )}
      {hasTools && <div className="min-w-0 pl-9"><ToolList events={toolEvents} errorsOnly={!showTools} /></div>}
    </div>
  );
}

const HistoryRow = memo(function HistoryRow({ message, steeredSegment, segmentShowAvatar, attachedActivity, startsTurn, separated, threadId, agentConfig, userProfile, showToolEvents, showDiagnostics, contextWindowTokens, isLatest, onRetry }: {
  message: Message;
  steeredSegment?: SteeredSegment;
  segmentShowAvatar: boolean;
  attachedActivity?: AutomationActivityMetadata;
  startsTurn: boolean;
  separated: boolean;
  threadId: string | null;
  agentConfig?: AgentConfig | null;
  userProfile?: UserProfile | null;
  showToolEvents: boolean;
  showDiagnostics: boolean;
  contextWindowTokens: number | null;
  isLatest: boolean;
  onRetry?: Props["onRetryMessage"];
}) {
  return (
    <>
      {steeredSegment && (
        <StreamingBubble content={steeredSegment.content} threadId={threadId} agentConfig={agentConfig ?? null} showAvatar={segmentShowAvatar} />
      )}
      <div
        id={typeof message.seq === "number" ? String(message.seq) : `msg-${message.id}`}
        data-message-id={message.id}
        data-hot-candidate="1"
        data-message-seq={message.seq}
        data-created-at={message.created_at}
        className={separated ? "mt-3" : undefined}
      >
        <MessageBubble
          message={message}
          attachedActivity={attachedActivity}
          threadId={threadId}
          agentConfig={agentConfig}
          userProfile={userProfile}
          showAvatar={startsTurn}
          showToolEvents={showToolEvents}
          showDiagnostics={showDiagnostics}
          contextWindowTokens={contextWindowTokens}
          isLatest={isLatest}
          onRetry={onRetry}
        />
      </div>
    </>
  );
});

// Stable synthetic message identity while only the parent updates.
const StreamingBubble = memo(function StreamingBubble({ content, threadId, agentConfig, showAvatar }: {
  content: string;
  threadId: string | null;
  agentConfig: AgentConfig | null;
  showAvatar: boolean;
}) {
  const message = useMemo(() => ({ role: "assistant" as const, content, streaming: true }), [content]);
  return <MessageBubble message={message} threadId={threadId} agentConfig={agentConfig} showAvatar={showAvatar} />;
});

function ThinkingDots() {
  return (
    <div data-testid="thinking-dots" role="status" aria-label="Thinking" className="flex items-center gap-1.5 px-1 py-1.5 text-fg-faint">
      <span className="jarela-thinking-dot" />
      <span className="jarela-thinking-dot" />
      <span className="jarela-thinking-dot" />
    </div>
  );
}

function ThinkingLine({ text }: { text: string }) {
  const [open, setOpen] = useState(false);
  const preview = text.replace(/\s+/g, " ").trim();
  const tail = preview.length > 60 ? preview.slice(-60) : preview;
  return (
    <div className="w-full min-w-0 max-w-full flex flex-col items-start gap-0.5">
      <MetaRow accent="amber" fullWidth onClick={() => setOpen((v) => !v)} expanded={open} aria-label="toggle thinking details">
        <CollapseChevron open={open} size={9} />
        <Brain size={11} className="shrink-0" aria-hidden />
        <span className="font-medium">thinking</span>
        {!open && <span className="truncate italic opacity-60 flex-1 min-w-0 text-left">{tail}</span>}
      </MetaRow>
      {open && (
        <pre className="w-full px-2 py-1.5 text-[10px] text-fg-muted whitespace-pre-wrap break-words font-mono bg-surface-2/40 rounded border border-border/40">
          {text}
        </pre>
      )}
    </div>
  );
}

function QueuedBubble({ item, onRemove }: { item: QueuedMessageView; onRemove?: (id: string) => void }) {
  return (
    <div className="flex flex-row-reverse gap-2 items-end opacity-60 group">
      <div className="shrink-0 w-7" />
      <div className="max-w-[75%] rounded-2xl rounded-br-sm px-4 py-2.5 text-sm leading-relaxed bg-accent/40 border border-accent/40 border-dashed text-fg relative">
        <div className="flex items-center gap-1.5 text-[10px] uppercase tracking-wider text-accent/80 mb-1">
          <Hourglass size={10} />
          <span>queued</span>
          {item.attachmentCount > 0 && (
            <span className="text-fg-muted/70 normal-case tracking-normal">
              · {item.attachmentCount} attachment{item.attachmentCount === 1 ? "" : "s"}
            </span>
          )}
        </div>
        <p className="whitespace-pre-wrap break-words">{item.text}</p>
        {onRemove && (
          <button
            onClick={() => onRemove(item.id)}
            className="absolute -top-2 -right-2 w-5 h-5 rounded-full bg-surface-3 border border-border text-fg-muted hover:text-rose-700 dark:hover:text-rose-400 hover:border-rose-700 hidden group-hover:flex items-center justify-center"
            title="Remove from queue"
          >
            <X size={11} />
          </button>
        )}
      </div>
    </div>
  );
}

function useMessageVisibility({ threadId, reset, hideInternalOperations, agentConfig, streamingContent, thinkingContent, toolEvents, streaming, messages, onRetryMessage, filters }: Pick<Props, "threadId" | "agentConfig" | "streamingContent" | "thinkingContent" | "toolEvents" | "streaming" | "messages" | "onRetryMessage"> & {
  reset: () => void;
  hideInternalOperations: boolean;
  filters: Filters;
}) {
  const [revealedForAgent, setRevealedForAgent] = useState<string | null>(null);
  const autoRecoveredRef = useRef<string | null>(null);
  const compactChat = USAGE_PROFILES[agentConfig?.usage_profile ?? "custom"].compactChat;
  const showDiagnostics = !compactChat || (!!agentConfig && revealedForAgent === agentConfig.id);
  const [summaryPopoverOpen, setSummaryPopoverOpen] = useState(false);
  const hasStreamingContent = !!streamingContent;
  const hasThinkingContent = !!thinkingContent;
  const hasLiveToolEvents = !!toolEvents?.length;
  const hidePersistedDraft = !!streaming || hasStreamingContent;
  const displayMessages = useMemo(
    () => messages.filter((message) => message.metadata?.hidden_from_chat !== true),
    [messages],
  );

  const retryWorkflowStep = useMemo(
    () => onRetryMessage
      ? (request: WorkflowStepRetryRequest) => onRetryMessage(workflowStepRetryMessage(request), [])
      : null,
    [onRetryMessage],
  );

  // Uncategorised messages always show; tool_use/thinking gate inline rows, not messages.
  const visibleMessages = useMemo(() => displayMessages.filter((m) => {
    if (m.role === "assistant" && m.transcript_status === "in_progress" && hidePersistedDraft) return false;
    const key = categoryFilterKey(m.category);
    return key === null || filters[key];
  }), [displayMessages, hidePersistedDraft, filters]);

  const hiddenCount = displayMessages.length - visibleMessages.length;
  // Self-heal filter states that blank a whole thread: reset once per thread snapshot.
  useEffect(() => {
    if (displayMessages.length === 0 || hasStreamingContent) return;
    if (visibleMessages.length > 0) return;
    if (hiddenCount !== displayMessages.length) return;
    const lastId = displayMessages[displayMessages.length - 1]?.id ?? "none";
    const key = `${threadId ?? "no-thread"}:${displayMessages.length}:${lastId}`;
    if (autoRecoveredRef.current === key) return;
    autoRecoveredRef.current = key;
    reset();
  }, [threadId, displayMessages, visibleMessages.length, hiddenCount, hasStreamingContent, reset]);

  const availableChips = useMemo(() => {
    const set = new Set<MessageFilterKey>();
    for (const m of displayMessages) {
      const key = categoryFilterKey(m.category);
      if (key) set.add(key);
      if (m.tool_events && m.tool_events.length > 0) set.add("tool_use");
    }
    if (hasThinkingContent) set.add("thinking");
    if (hasLiveToolEvents) set.add("tool_use");
    return MESSAGE_FILTER_KEYS.filter((key) =>
      set.has(key) && !(hideInternalOperations && (key === "tool_use" || key === "thinking")),
    );
  }, [displayMessages, hasThinkingContent, hasLiveToolEvents, hideInternalOperations]);

  return { availableChips, setRevealedForAgent, compactChat, showDiagnostics, summaryPopoverOpen, setSummaryPopoverOpen, hasStreamingContent, displayMessages, retryWorkflowStep, visibleMessages };
}

function useHistoryRows({ visibleMessages, steeredSegments, threadId, agentConfig, userProfile, filters, hideInternalOperations, showDiagnostics, contextWindowTokens, hasStreamingContent, onRetryMessage }: Pick<Props, "steeredSegments" | "threadId" | "agentConfig" | "userProfile" | "contextWindowTokens" | "onRetryMessage"> & {
  visibleMessages: Message[];
  filters: Filters;
  hideInternalOperations: boolean;
  showDiagnostics: boolean;
  hasStreamingContent: boolean;
}) {
  return useMemo(() => {
    const attachedActivities = new Map<string, AutomationActivityMetadata>();
    const hiddenActivityIds = new Set<string>();
    for (let i = 0; i < visibleMessages.length - 1; i++) {
      const activityMessage = visibleMessages[i];
      const activity = activityMessage.metadata?.automation_activity;
      if (!activity) continue;
      const related = visibleMessages[i + 1];
      const matches = !related.metadata?.automation_activity && (
        activity.source_kind === "bridge"
          ? related.role === "user" && related.metadata?.bridge_conversation?.key === activity.source_id
          : related.role === "assistant" && related.category === activity.source_kind
      );
      if (!matches) continue;
      attachedActivities.set(related.id, activity);
      hiddenActivityIds.add(activityMessage.id);
    }
    const segmentsById = new Map(steeredSegments?.map((segment) => [segment.id, segment]));
    const startsTurns = new Map<string, boolean>();
    let previousRole: Message["role"] | null = null;
    for (const message of visibleMessages) {
      if (hiddenActivityIds.has(message.id)) continue;
      startsTurns.set(message.id, previousRole === null || previousRole !== message.role);
      previousRole = message.role;
    }
    return visibleMessages.map((msg, i) => {
      if (hiddenActivityIds.has(msg.id)) return null;
      const startsTurn = startsTurns.get(msg.id) ?? false;
      return (
        <HistoryRow
          key={msg.id}
          message={msg}
          steeredSegment={segmentsById.get(msg.id)}
          segmentShowAvatar={i === 0 || visibleMessages[i - 1].role !== "assistant"}
          attachedActivity={attachedActivities.get(msg.id)}
          startsTurn={startsTurn}
          separated={startsTurn && i > 0}
          threadId={threadId ?? null}
          agentConfig={agentConfig}
          userProfile={userProfile}
          showToolEvents={filters.tool_use && !hideInternalOperations}
          showDiagnostics={showDiagnostics && !hideInternalOperations}
          contextWindowTokens={contextWindowTokens ?? null}
          isLatest={i === visibleMessages.length - 1 && !hasStreamingContent}
          onRetry={onRetryMessage}
        />
      );
    });
  }, [visibleMessages, steeredSegments, threadId, agentConfig, userProfile, filters, hideInternalOperations, showDiagnostics, contextWindowTokens, hasStreamingContent, onRetryMessage]);
}

interface DragPointer {
  pointerId: number | null;
  frame: number | null;
  autoScrollFrame: number | null;
  autoScrollLock: -1 | 0 | 1;
  autoScrollVelocity: number;
  autoScrollPointerY: number | null;
  y: number | null;
  startY: number | null;
  moved: boolean;
  previewHotSinceSeq: number | null;
}

const IDLE_POINTER: DragPointer = { pointerId: null, frame: null, autoScrollFrame: null, autoScrollLock: 0, autoScrollVelocity: 0, autoScrollPointerY: null, y: null, startY: null, moved: false, previewHotSinceSeq: null };

function cancelPointerFrames(p: DragPointer) {
  for (const frame of [p.frame, p.autoScrollFrame]) {
    if (frame !== null) cancelAnimationFrame(frame);
  }
}

function useFocusDragState() {
  const pointerRef = useRef<DragPointer>({ ...IDLE_POINTER });
  const state = {
    pointer: pointerRef.current,
    suppressBoundaryClickRef: useRef(false),
    dragGuideRef: useRef<HTMLDivElement>(null),
    dragGuideStatsRef: useRef<HTMLSpanElement>(null),
    dragMaskRef: useRef<HTMLDivElement>(null),
  };
  const [isDraggingFocus, setIsDraggingFocus] = useState(false);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [pendingHotSinceSeq, setPendingHotSinceSeq] = useState<number | null>(null);
  useEffect(() => () => cancelPointerFrames(pointerRef.current), []);
  return { ...state, isDraggingFocus, setIsDraggingFocus, confirmOpen, setConfirmOpen, pendingHotSinceSeq, setPendingHotSinceSeq };
}

type FocusDragState = ReturnType<typeof useFocusDragState>;

interface FocusOptions {
  scrollRef: Ref<HTMLDivElement>;
  visibleMessages: Message[];
  effectiveHotSinceSeq: number | null;
  maskRegionRef: Ref<HTMLDivElement>;
  topControlsRef: Ref<HTMLDivElement>;
  bottomOverlayHeight: number;
  atBottomRef: RefObject<boolean>;
  hostRef: Ref<HTMLDivElement>;
  streaming: boolean | undefined;
  onSetContextPin: Props["onSetContextPin"];
  setSummaryPopoverOpen: SetState<boolean>;
  warmSummary: string | null | undefined;
  warmSummaryBeforeSeq: number | null | undefined;
}

function hideMask(mask: HTMLDivElement) {
  mask.style.opacity = "0";
  mask.style.height = "0px";
}

function useFocusGeometry({ scrollRef, visibleMessages, effectiveHotSinceSeq, maskRegionRef }: FocusOptions, dragMaskRef: Ref<HTMLDivElement>) {
  function pickHotSinceSeqFromPointerY(clientY: number): number | null {
    const root = scrollRef.current;
    if (!root || visibleMessages.length === 0) return effectiveHotSinceSeq;
    const candidates = Array.from(root.querySelectorAll<HTMLElement>("[data-hot-candidate='1'][data-message-seq]"));
    if (candidates.length === 0) return effectiveHotSinceSeq;
    for (let i = 0; i < candidates.length - 1; i++) {
      const currentTop = candidates[i].getBoundingClientRect().top;
      const nextTop = candidates[i + 1].getBoundingClientRect().top;
      if (clientY < currentTop + (nextTop - currentTop) / 2) return Number(candidates[i].dataset.messageSeq);
    }
    const lastSeq = Number(candidates[candidates.length - 1]?.dataset.messageSeq);
    return Number.isFinite(lastSeq) ? lastSeq : effectiveHotSinceSeq;
  }

  // Warm is everything with seq < hot_since_seq; rows without a seq are always hot.
  const boundaryIndexFor = useCallback((seq: number | null = effectiveHotSinceSeq): number => {
    if (seq === null || visibleMessages.length === 0) return -1;
    let lastWarm = -1;
    for (let i = 0; i < visibleMessages.length; i++) {
      const s = visibleMessages[i].seq;
      if (typeof s === "number" && s < seq) lastWarm = i;
    }
    return lastWarm + 1;
  }, [effectiveHotSinceSeq, visibleMessages]);

  function countOlderForHotSince(seq: number | null = effectiveHotSinceSeq): number {
    return Math.max(0, boundaryIndexFor(seq));
  }

  function lineStatsForHotSince(seq: number | null = effectiveHotSinceSeq): string {
    const older = countOlderForHotSince(seq);
    return `recent ${Math.max(0, visibleMessages.length - older)} · warm ${older}`;
  }

  const boundaryTopFor = useCallback((root: HTMLDivElement, region: HTMLDivElement): number | null => {
    const regionTop = region.getBoundingClientRect().top;
    const boundary = root.querySelector<HTMLElement>("[data-focus-boundary='1'] [aria-label='conversation focus boundary']");
    if (boundary) {
      const rect = boundary.getBoundingClientRect();
      return rect.top + (rect.height / 2) - regionTop;
    }
    const candidates = Array.from(root.querySelectorAll<HTMLElement>("[data-hot-candidate='1']"));
    if (candidates.length === 0 || visibleMessages.length === 0) return null;
    const targetIndex = boundaryIndexFor(effectiveHotSinceSeq);
    if (effectiveHotSinceSeq === null || targetIndex < 0 || targetIndex >= visibleMessages.length) {
      return candidates[candidates.length - 1].getBoundingClientRect().bottom - regionTop;
    }
    const target = candidates[targetIndex];
    return target ? target.getBoundingClientRect().top - regionTop : null;
  }, [boundaryIndexFor, effectiveHotSinceSeq, visibleMessages.length]);

  const updateBoundaryMask = useCallback(() => {
    const mask = dragMaskRef.current;
    if (!mask) return;
    const root = scrollRef.current;
    const region = maskRegionRef.current;
    if (!root || !region) return;
    const first = root.querySelector<HTMLElement>("[data-hot-candidate='1']");
    const topStart = first ? first.getBoundingClientRect().top - region.getBoundingClientRect().top : null;
    const boundaryTop = boundaryTopFor(root, region);
    if (topStart === null || boundaryTop === null) return hideMask(mask);

    const regionRect = region.getBoundingClientRect();
    const rootRect = root.getBoundingClientRect();
    const viewportTop = Math.max(0, rootRect.top - regionRect.top);
    const viewportBottom = Math.min(regionRect.height, rootRect.bottom - regionRect.top);
    const top = Math.max(Math.min(topStart, boundaryTop), viewportTop);
    const bottom = Math.min(Math.max(topStart, boundaryTop), viewportBottom);
    const height = Math.max(0, bottom - top);
    if (height < 2) return hideMask(mask);

    mask.style.transform = `translateY(${top}px)`;
    mask.style.height = `${height}px`;
    mask.style.borderBottom = boundaryTop >= viewportTop && boundaryTop <= viewportBottom
      ? "1px solid rgba(59,130,246,0.42)"
      : "0";
    mask.style.opacity = "1";
  }, [boundaryTopFor, dragMaskRef, maskRegionRef, scrollRef]);

  return { pickHotSinceSeqFromPointerY, boundaryIndexFor, countOlderForHotSince, lineStatsForHotSince, updateBoundaryMask };
}

type FocusGeometry = ReturnType<typeof useFocusGeometry>;

function autoScrollVelocity(lock: -1 | 0 | 1, clientY: number, rect: { top: number; bottom: number }, edge: number): number {
  if (lock === 0) return 0;
  const depth = lock === -1 ? Math.max(0, rect.top + edge - clientY) : Math.max(0, clientY - (rect.bottom - edge));
  const t = Math.min(1, depth / edge);
  return lock * (2 + (t * t * 26));
}

function createFocusAutoScroll({ topControlsRef, bottomOverlayHeight, scrollRef, atBottomRef }: FocusOptions, d: FocusDragState, scheduleDragFromPointer: (clientY: number) => void) {
  function unobscuredScrollBounds(scroller: HTMLDivElement) {
    const rect = scroller.getBoundingClientRect();
    const top = Math.max(rect.top, topControlsRef.current?.getBoundingClientRect().bottom ?? rect.top);
    const bottom = Math.max(top + 1, rect.bottom - bottomOverlayHeight);
    return { top, bottom, height: bottom - top };
  }

  function stepAutoScroll() {
    const scroller = scrollRef.current;
    const velocity = d.pointer.autoScrollVelocity;
    if (!scroller || velocity === 0) {
      d.pointer.autoScrollFrame = null;
      return;
    }
    const prevTop = scroller.scrollTop;
    const maxTop = Math.max(0, scroller.scrollHeight - scroller.clientHeight);
    const nextTop = Math.max(0, Math.min(maxTop, prevTop + velocity));
    scroller.scrollTop = nextTop;

    const pointerY = d.pointer.autoScrollPointerY;
    if (pointerY !== null) {
      const rect = unobscuredScrollBounds(scroller);
      scheduleDragFromPointer(Math.max(rect.top + 1, Math.min(rect.bottom - 1, pointerY)));
    }

    if (Math.abs(nextTop - prevTop) < 0.1 && (nextTop === 0 || nextTop === maxTop)) {
      d.pointer.autoScrollFrame = null;
      return;
    }
    d.pointer.autoScrollFrame = requestAnimationFrame(stepAutoScroll);
  }

  function updateAutoScrollFromPointer(clientY: number) {
    d.pointer.autoScrollPointerY = clientY;
    const scroller = scrollRef.current;
    if (!scroller) return;
    const rect = unobscuredScrollBounds(scroller);
    const edge = Math.min(180, Math.max(72, rect.height * 0.24));
    const release = edge + 18;
    let lock = d.pointer.autoScrollLock;
    if (lock === -1 && clientY > rect.top + release) lock = 0;
    if (lock === 1 && clientY < rect.bottom - release) lock = 0;
    if (lock === 0) {
      if (clientY < rect.top + edge) lock = -1;
      else if (clientY > rect.bottom - edge) lock = 1;
    }
    d.pointer.autoScrollLock = lock;
    const velocity = autoScrollVelocity(lock, clientY, rect, edge);
    d.pointer.autoScrollVelocity = velocity;
    if (velocity !== 0 && d.pointer.autoScrollFrame === null) {
      atBottomRef.current = false;
      d.pointer.autoScrollFrame = requestAnimationFrame(stepAutoScroll);
    }
  }

  return { unobscuredScrollBounds, updateAutoScrollFromPointer };
}

function suppressNextClick(ref: RefObject<boolean>) {
  ref.current = true;
  requestAnimationFrame(() => {
    ref.current = false;
  });
}

function releaseCapture(e: PointerEvent<HTMLButtonElement>) {
  if (e.currentTarget.hasPointerCapture(e.pointerId)) e.currentTarget.releasePointerCapture(e.pointerId);
}

function createFocusDragging(opts: FocusOptions, d: FocusDragState, geometry: FocusGeometry) {
  const { scrollRef, atBottomRef, hostRef, effectiveHotSinceSeq, streaming, onSetContextPin, setSummaryPopoverOpen } = opts;
  const { pickHotSinceSeqFromPointerY, lineStatsForHotSince, updateBoundaryMask } = geometry;

  function clearDragState() {
    cancelPointerFrames(d.pointer);
    Object.assign(d.pointer, IDLE_POINTER);
    d.setIsDraggingFocus(false);
    if (d.dragGuideRef.current) d.dragGuideRef.current.style.opacity = "0";
    if (d.dragGuideStatsRef.current) d.dragGuideStatsRef.current.textContent = "";
    requestAnimationFrame(() => updateBoundaryMask());
  }

  const { unobscuredScrollBounds, updateAutoScrollFromPointer } = createFocusAutoScroll(opts, d, scheduleDragFromPointer);

  function updateDragFromPointer(clientY: number) {
    const scroller = scrollRef.current;
    if (!scroller) return;
    const rect = unobscuredScrollBounds(scroller);
    const clampedY = Math.max(rect.top + 1, Math.min(rect.bottom - 1, clientY));
    const hostTop = hostRef.current?.getBoundingClientRect().top;
    if (hostTop !== undefined && d.dragGuideRef.current) {
      d.dragGuideRef.current.style.transform = `translateY(${clampedY - hostTop}px)`;
      d.dragGuideRef.current.style.opacity = "1";
    }
    const next = pickHotSinceSeqFromPointerY(clampedY);
    if (d.pointer.previewHotSinceSeq !== next) {
      d.pointer.previewHotSinceSeq = next;
      if (d.dragGuideStatsRef.current) d.dragGuideStatsRef.current.textContent = lineStatsForHotSince(next);
    }
    updateBoundaryMask();
  }

  function scheduleDragFromPointer(clientY: number) {
    d.pointer.y = clientY;
    if (d.pointer.frame !== null) return;
    d.pointer.frame = requestAnimationFrame(() => {
      d.pointer.frame = null;
      if (d.pointer.y === null) return;
      updateDragFromPointer(d.pointer.y);
    });
  }

  function trackPointer(clientY: number) {
    updateAutoScrollFromPointer(clientY);
    scheduleDragFromPointer(clientY);
  }

  return {
    handleBoundaryPointerDown(e: PointerEvent<HTMLButtonElement>) {
      if (streaming || !onSetContextPin) return;
      atBottomRef.current = false;
      d.pointer.pointerId = e.pointerId;
      d.pointer.startY = e.clientY;
      d.pointer.moved = false;
      d.pointer.previewHotSinceSeq = effectiveHotSinceSeq;
      e.currentTarget.setPointerCapture(e.pointerId);
      d.setIsDraggingFocus(true);
      trackPointer(e.clientY);
    },
    handleBoundaryPointerMove(e: PointerEvent<HTMLButtonElement>) {
      if (d.pointer.pointerId !== e.pointerId) return;
      if (d.pointer.startY !== null && Math.abs(e.clientY - d.pointer.startY) > 3) d.pointer.moved = true;
      trackPointer(e.clientY);
    },
    handleBoundaryPointerUp(e: PointerEvent<HTMLButtonElement>) {
      if (d.pointer.pointerId !== e.pointerId) return;
      releaseCapture(e);
      if (!d.pointer.moved) {
        suppressNextClick(d.suppressBoundaryClickRef);
        setSummaryPopoverOpen((x) => !x);
        clearDragState();
        return;
      }
      const next = pickHotSinceSeqFromPointerY(d.pointer.y ?? e.clientY);
      suppressNextClick(d.suppressBoundaryClickRef);
      clearDragState();
      if (next === null || next === effectiveHotSinceSeq) return;
      d.setPendingHotSinceSeq(next);
      d.setConfirmOpen(true);
    },
    handleBoundaryPointerCancel(e: PointerEvent<HTMLButtonElement>) {
      if (d.pointer.pointerId !== e.pointerId) return;
      releaseCapture(e);
      clearDragState();
    },
    handleBoundaryClick(e: MouseEvent<HTMLButtonElement>) {
      e.preventDefault();
      if (d.suppressBoundaryClickRef.current) return;
      setSummaryPopoverOpen((x) => !x);
    },
  };
}

function summaryState(warmSummary: string | null | undefined, warmSummaryBeforeSeq: number | null | undefined, effectiveHotSinceSeq: number | null, streaming: boolean | undefined) {
  const hasWarmSummary = !!warmSummary;
  const committedAtPin = effectiveHotSinceSeq !== null && warmSummaryBeforeSeq === effectiveHotSinceSeq;
  // A committed boundary whose chat range had nothing to summarise (e.g. a bridge-only agent).
  const summaryCommittedEmpty = !hasWarmSummary && committedAtPin;
  const summaryFresh = hasWarmSummary && committedAtPin;
  const summaryUpdating = hasWarmSummary && !summaryFresh && !!streaming;
  return {
    summaryCommittedEmpty,
    summaryFresh,
    summaryReady: summaryFresh || summaryCommittedEmpty,
    summaryUpdating,
    summaryStale: hasWarmSummary && !summaryFresh && !summaryUpdating,
  };
}

function useConversationFocus(opts: FocusOptions) {
  const { visibleMessages, effectiveHotSinceSeq, onSetContextPin } = opts;
  const d = useFocusDragState();
  const geometry = useFocusGeometry(opts, d.dragMaskRef);
  const { boundaryIndexFor, countOlderForHotSince, lineStatsForHotSince, updateBoundaryMask } = geometry;
  const handlers = createFocusDragging(opts, d, geometry);
  const { isDraggingFocus, dragGuideRef, dragGuideStatsRef, confirmOpen, setConfirmOpen, pendingHotSinceSeq, setPendingHotSinceSeq } = d;

  const hotCountFor = (seq: number | null) => {
    const index = boundaryIndexFor(seq);
    return index < 0 ? null : visibleMessages.length - index;
  };
  const currentHotCount = hotCountFor(effectiveHotSinceSeq);
  const nextHotCount = hotCountFor(pendingHotSinceSeq);
  const removesFromRecent = currentHotCount !== null && nextHotCount !== null && nextHotCount < currentHotCount;
  const summary = summaryState(opts.warmSummary, opts.warmSummaryBeforeSeq, effectiveHotSinceSeq, opts.streaming);

  useEffect(() => {
    requestAnimationFrame(() => updateBoundaryMask());
  }, [isDraggingFocus, updateBoundaryMask]);

  return {
    dragMaskRef: d.dragMaskRef,
    updateBoundaryMask,
    boundaryProps: { ...handlers, effectiveHotSinceSeq, boundaryIndexFor, lineStatsForHotSince, isDraggingFocus, summaryFresh: summary.summaryFresh },
    summaryProps: { ...summary, countOlderForHotSince, effectiveHotSinceSeq },
    moveProps: { confirmOpen, setConfirmOpen, pendingHotSinceSeq, setPendingHotSinceSeq, nextHotCount, visibleMessages, removesFromRecent, onSetContextPin },
    overlayProps: { isDraggingFocus, dragGuideRef, dragGuideStatsRef, lineStatsForHotSince, effectiveHotSinceSeq },
  };
}

type ConversationFocus = ReturnType<typeof useConversationFocus>;

// While the user is at the bottom they follow new content; scrolling away stops following.
function useScrollTracking({ displayMessages, streamingContent }: { displayMessages: Message[]; streamingContent: string | undefined }) {
  const atBottomRef = useRef(true);
  const [showScrollButton, setShowScrollButton] = useState(false);
  const hasScrollTarget = displayMessages.length > 0 || !!streamingContent;

  // Moving `hotSince` relocates the divider without changing scrollHeight, so the
  // view is re-anchored on the row the user last scrolled to.
  const boundaryAnchorRef = useRef<{ id: string; top: number } | null>(null);
  const captureBoundaryAnchor = useCallback((el: HTMLDivElement) => {
    if (atBottomRef.current) { boundaryAnchorRef.current = null; return; }
    const containerTop = el.getBoundingClientRect().top;
    const nodes = el.querySelectorAll<HTMLElement>("[data-message-id]");
    // Binary search: rows are in transcript order, and a linear scan forces a layout read per row.
    let low = 0;
    let high = nodes.length;
    while (low < high) {
      const mid = low + Math.floor((high - low) / 2);
      if (nodes[mid].getBoundingClientRect().top - containerTop >= -4) high = mid;
      else low = mid + 1;
    }
    const node = nodes[low];
    boundaryAnchorRef.current = node
      ? { id: node.dataset.messageId ?? "", top: node.getBoundingClientRect().top - containerTop }
      : null;
  }, []);

  // A programmatic smooth scroll starts "near bottom"; the lock stops bottom-follow cancelling it.
  const programmaticScrollUntilRef = useRef(0);
  const syncScrollButton = useCallback((el: HTMLDivElement) => {
    const isAtBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 100;
    const locked = Date.now() < programmaticScrollUntilRef.current;
    atBottomRef.current = isAtBottom && !locked;
    setShowScrollButton(!atBottomRef.current && hasScrollTarget);
  }, [hasScrollTarget]);

  const scrollTargetIntoView = useCallback((target: HTMLElement) => {
    const reducedMotion = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false;
    programmaticScrollUntilRef.current = Date.now() + (reducedMotion ? 0 : PROGRAMMATIC_SCROLL_LOCK_MS);
    atBottomRef.current = false;
    setShowScrollButton(hasScrollTarget);
    target.scrollIntoView({ behavior: reducedMotion ? "auto" : "smooth", block: "center" });
    target.classList.add("jarela-deep-link-flash");
    window.setTimeout(() => target.classList.remove("jarela-deep-link-flash"), 1600);
  }, [hasScrollTarget]);

  return { atBottomRef, showScrollButton, setShowScrollButton, hasScrollTarget, boundaryAnchorRef, captureBoundaryAnchor, syncScrollButton, scrollTargetIntoView };
}

type ScrollTracking = ReturnType<typeof useScrollTracking>;

function useScrollAnchors({ scrollRef, atBottomRef, syncScrollButton, displayMessages, streamingContent, updateBoundaryMask, loadingMore, setShowScrollButton, hasScrollTarget, messages, hasMore, onLoadMore, captureBoundaryAnchor, effectiveHotSinceSeq, boundaryAnchorRef }: ScrollTracking & Pick<Props, "streamingContent" | "loadingMore" | "messages" | "hasMore" | "onLoadMore"> & {
  scrollRef: Ref<HTMLDivElement>;
  displayMessages: Message[];
  updateBoundaryMask: () => void;
  effectiveHotSinceSeq: number | null;
}) {
  const prependAnchorRef = useRef<{ scrollHeight: number; scrollTop: number } | null>(null);
  const scrollFrameRef = useRef<number | null>(null);
  const pendingScrollTargetRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => () => {
    if (scrollFrameRef.current !== null) cancelAnimationFrame(scrollFrameRef.current);
  }, []);

  useEffect(() => {
    const el = scrollRef.current;
    // The prepend layout effect owns scrollTop until its anchor is consumed.
    if (!el || prependAnchorRef.current) return;
    if (atBottomRef.current) el.scrollTop = el.scrollHeight;
  }); // intentionally no deps — runs after every render

  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el || atBottomRef.current || prependAnchorRef.current) return;
    syncScrollButton(el);
  }, [atBottomRef, displayMessages.length, scrollRef, streamingContent, syncScrollButton]);

  // Keep the bottom pinned when the container itself resizes (e.g. the on-screen keyboard opens).
  useEffect(() => {
    const el = scrollRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(() => {
      if (prependAnchorRef.current) return;
      if (atBottomRef.current) el.scrollTop = el.scrollHeight;
      syncScrollButton(el);
      updateBoundaryMask();
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, [atBottomRef, scrollRef, syncScrollButton, updateBoundaryMask]);

  useLayoutEffect(() => {
    const el = scrollRef.current;
    const anchor = prependAnchorRef.current;
    if (!el || !anchor || loadingMore) return;
    const delta = el.scrollHeight - anchor.scrollHeight;
    if (delta > 0) {
      el.scrollTop = anchor.scrollTop + delta;
      atBottomRef.current = false;
      setShowScrollButton(hasScrollTarget);
    }
    prependAnchorRef.current = null;
  }, [messages, loadingMore, hasScrollTarget, scrollRef, atBottomRef, setShowScrollButton]);

  const prevHotSinceRef = useRef<number | null>(effectiveHotSinceSeq);
  useLayoutEffect(() => {
    const prev = prevHotSinceRef.current;
    prevHotSinceRef.current = effectiveHotSinceSeq;
    if (prev === effectiveHotSinceSeq) return;
    const el = scrollRef.current;
    const anchor = boundaryAnchorRef.current;
    if (!el || !anchor || atBottomRef.current || prependAnchorRef.current) return;
    const node = el.querySelector(`[data-message-id="${anchor.id.replace(/"/g, '\\"')}"]`) as HTMLElement | null;
    if (!node) return;
    el.scrollTop += node.getBoundingClientRect().top - el.getBoundingClientRect().top - anchor.top;
  }, [atBottomRef, boundaryAnchorRef, effectiveHotSinceSeq, scrollRef]);

  return function handleScroll(e: UIEvent<HTMLDivElement>) {
    pendingScrollTargetRef.current = e.currentTarget;
    if (scrollFrameRef.current !== null) return;
    scrollFrameRef.current = requestAnimationFrame(() => {
      scrollFrameRef.current = null;
      const target = pendingScrollTargetRef.current;
      pendingScrollTargetRef.current = null;
      if (!target) return;
      if (hasMore && !loadingMore && onLoadMore && target.scrollTop < 60) {
        prependAnchorRef.current = { scrollHeight: target.scrollHeight, scrollTop: target.scrollTop };
        onLoadMore();
      }
      syncScrollButton(target);
      updateBoundaryMask();
      captureBoundaryAnchor(target);
    });
  };
}

function useTranscriptNavigation({ scrollRef, scrollTargetIntoView, displayMessages, atBottomRef, setShowScrollButton, effectiveHotSinceSeq }: ScrollTracking & {
  scrollRef: Ref<HTMLDivElement>;
  displayMessages: Message[];
  effectiveHotSinceSeq: number | null;
}) {
  useEffect(() => {
    function scrollToHashTarget() {
      if (typeof window === "undefined") return;
      const hash = window.location.hash;
      if (!hash.startsWith("#msg-")) return;
      const id = decodeURIComponent(hash.slice(5));
      const root = scrollRef.current;
      if (!root) return;
      requestAnimationFrame(() => {
        const el = root.querySelector(`[data-message-id="${id.replace(/"/g, '\\"')}"]`) as HTMLElement | null;
        if (!el) return;
        scrollTargetIntoView(el);
        // Strip the hash without a hashchange so later renders don't yank back to it.
        const { pathname, search } = window.location;
        window.history.replaceState(null, "", pathname + search);
      });
    }
    scrollToHashTarget();
    window.addEventListener("hashchange", scrollToHashTarget);
    return () => window.removeEventListener("hashchange", scrollToHashTarget);
  }, [displayMessages.length, scrollRef, scrollTargetIntoView]);

  useEffect(() => {
    function handleResize() {
      const el = scrollRef.current;
      if (!el || !atBottomRef.current) return;
      requestAnimationFrame(() => {
        el.scrollTop = el.scrollHeight;
      });
    }
    window.addEventListener("resize", handleResize);
    window.addEventListener("orientationchange", handleResize);
    return () => {
      window.removeEventListener("resize", handleResize);
      window.removeEventListener("orientationchange", handleResize);
    };
  }, [atBottomRef, scrollRef]);

  function scrollToBottom() {
    const el = scrollRef.current;
    if (!el) return;
    atBottomRef.current = true;
    el.scrollTop = el.scrollHeight;
    setShowScrollButton(false);
  }

  function scrollToBoundaryLine() {
    const root = scrollRef.current;
    if (!root) return;
    const boundary = effectiveHotSinceSeq !== null
      ? document.getElementById(`context-boundary-${effectiveHotSinceSeq}`)
      : root.querySelector("[data-focus-boundary='1']") as HTMLElement | null;
    if (boundary) scrollTargetIntoView(boundary);
  }

  return { scrollToBottom, scrollToBoundaryLine };
}

const CHIP_BASE = "min-h-11 sm:min-h-8 min-w-0 inline-flex items-center justify-center gap-1 rounded-md border px-2 py-1 text-xs leading-4 transition-colors";

function chipTitle(key: MessageFilterKey, on: boolean): string {
  const label = CHIP_LABELS[key];
  // ADR-0044 — channel chips also decide whether that history reaches the next turn.
  if (CHANNEL_SCOPED_FILTER_KEYS.has(key)) {
    return on ? `Hide + exclude ${label} from the next turn` : `Show + include ${label} in the next turn`;
  }
  return on ? `Hide ${label} messages` : `Show ${label} messages`;
}

function MessageFilterControls({ hasTopControls, topControlsRef, setTopControlsOpen, topControlsOpen, topControlsId, compactChat, showDiagnostics, hiddenCount, setRevealedForAgent, agentConfig, availableChips, filters, toggle, onSetContextPin, scrollToBoundaryLine, hasContextPin }: ReturnType<typeof useMessageVisibility> & ReturnType<typeof useMessageControls> & Pick<Props, "agentConfig" | "onSetContextPin"> & {
  hiddenCount: number;
  filters: Filters;
  toggle: (key: MessageFilterKey) => void;
  scrollToBoundaryLine: () => void;
  hasContextPin: boolean;
}) {
  if (!hasTopControls) return null;
  return (
    <div ref={topControlsRef} className="absolute inset-x-0 top-[calc(var(--app-safe-top)+3rem)] z-30">
      <div className="chat-filter-banner w-full border-b border-border/30 bg-surface/60 backdrop-blur-md">
        <button
          type="button"
          onClick={() => setTopControlsOpen((v) => !v)}
          aria-expanded={topControlsOpen}
          aria-controls={topControlsOpen ? topControlsId : undefined}
          className="workspace-gutter min-h-11 sm:min-h-8 w-full flex flex-wrap items-center gap-x-2 gap-y-1 py-1.5 text-left text-xs text-fg-subtle hover:text-fg transition-colors"
        >
          <CollapseChevron open={topControlsOpen} size={10} />
          <span className="font-medium">Filters & focus</span>
          {compactChat && <span className="text-[11px] text-fg-faint">{showDiagnostics ? "Details on" : "Chat only"}</span>}
          {hiddenCount > 0 && (
            <span className="ml-auto text-[11px] text-fg-faint" aria-live="polite">
              {hiddenCount} hidden
            </span>
          )}
        </button>

        {topControlsOpen && (
          <div
            id={topControlsId}
            role="region"
            aria-label="Message filters and focus"
            className="workspace-gutter grid grid-cols-2 sm:flex sm:flex-wrap items-center gap-2 max-h-[35dvh] overflow-y-auto overscroll-contain pt-1 pb-2"
          >
            {compactChat && (
              <button
                type="button"
                className={`${CHIP_BASE} ${showDiagnostics
                  ? "border-accent/40 bg-accent/10 text-fg"
                  : "border-border/60 bg-surface-2/70 text-fg-muted hover:text-fg hover:border-accent/40"
                  }`}
                aria-pressed={showDiagnostics}
                aria-label={showDiagnostics ? "Hide technical details" : "Show technical details"}
                onClick={() => setRevealedForAgent(showDiagnostics ? null : agentConfig?.id ?? null)}
              >
                {showDiagnostics ? <Eye size={10} /> : <EyeOff size={10} />}
                Technical details
              </button>
            )}
            {availableChips.filter((key) => showDiagnostics || (key !== "tool_use" && key !== "thinking")).map((key) => {
              const on = filters[key];
              const Icon = on ? Eye : EyeOff;
              return (
                <button
                  key={key}
                  type="button"
                  onClick={() => toggle(key)}
                  className={`${CHIP_BASE} ${on
                    ? "border-border/70 bg-surface-2/70 text-fg-muted hover:text-fg"
                    : "border-border/35 bg-transparent text-fg-faint line-through decoration-fg-faint/60 hover:text-fg-muted"}`}
                  title={chipTitle(key, on)}
                  aria-pressed={on}
                >
                  <Icon size={10} />
                  <span>{CHIP_LABELS[key]}</span>
                </button>
              );
            })}
            {onSetContextPin && (
              <button
                type="button"
                onClick={scrollToBoundaryLine}
                disabled={!hasContextPin}
                className="min-h-11 sm:min-h-8 min-w-0 col-span-2 sm:ml-auto rounded-md border border-border/60 bg-surface-2/70 px-2 py-1 text-xs leading-4 text-fg-muted transition-colors hover:border-accent/40 hover:text-fg disabled:cursor-not-allowed disabled:opacity-40 disabled:hover:border-border/60 disabled:hover:text-fg-muted"
                title={hasContextPin ? "Locate the focus boundary in the message list" : "Set a focus boundary first (drag the divider or pin a message) to enable this"}
              >
                Locate boundary line
              </button>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

function summaryBadge({ summaryUpdating, summaryReady, summaryStale }: ConversationFocus["summaryProps"]) {
  if (summaryUpdating) return { label: "updating", cls: "border-accent/40 bg-accent/10 text-accent" };
  if (summaryReady) return { label: "ready", cls: "border-emerald-500/30 bg-emerald-500/10 text-emerald-600 dark:text-emerald-400" };
  if (summaryStale) return { label: "needs refresh", cls: "border-amber-500/30 bg-amber-500/10 text-amber-700 dark:text-amber-400" };
  return { label: "pending", cls: "border-border bg-surface-2 text-fg-faint" };
}

function summaryNote({ summaryFresh, summaryCommittedEmpty, summaryStale }: ConversationFocus["summaryProps"], hasChannelSummaries: boolean): string {
  if (summaryFresh) return "Showing the latest summary for messages above the boundary line.";
  if (summaryCommittedEmpty) {
    return hasChannelSummaries
      ? "No chat messages above the boundary line; automation activity there is summarised below."
      : "Nothing above the boundary line needed summarising.";
  }
  if (summaryStale) return "This summary is from an older focus and will refresh after the next reply.";
  return "No summary yet. It will appear after the next reply.";
}

function FocusSummaryDialog({ summaryPopoverOpen, setSummaryPopoverOpen, warmChannelSummaries, hasMore, warmSummary, warmSummaryBeforeSeq, warmSummaryComputedAt, streaming, warmSummaryTopics, ...summary }: ConversationFocus["summaryProps"] & Pick<Props, "hasMore" | "warmSummary" | "warmSummaryBeforeSeq" | "warmSummaryComputedAt" | "streaming" | "warmSummaryTopics"> & {
  summaryPopoverOpen: boolean;
  setSummaryPopoverOpen: SetState<boolean>;
  warmChannelSummaries: WarmChannelSummary[];
}) {
  if (!summaryPopoverOpen) return null;
  const badge = summaryBadge(summary);
  return (
    <Dialog open onClose={() => setSummaryPopoverOpen(false)} title="Earlier messages summary" size="xl" align="top" padded={false}>
      <div className="p-4 space-y-3">
        <div className="flex items-center gap-2">
          <span className={`text-[10px] px-1.5 py-px rounded border inline-flex items-center gap-1 ${badge.cls}`}>
            {summary.summaryUpdating && (
              <span className="h-2 w-2 rounded-full bg-accent animate-pulse" aria-label="Summary updating" />
            )}
            <span>{badge.label}</span>
          </span>
        </div>
        {!summary.summaryUpdating && (
          <p className="text-[11px] text-fg-faint">{summaryNote(summary, warmChannelSummaries.length > 0)}</p>
        )}
        <WarmSummaryCard
          olderCount={summary.countOlderForHotSince(summary.effectiveHotSinceSeq) + (hasMore ? 1 : 0)}
          summary={warmSummary ?? null}
          summaryBeforeSeq={warmSummaryBeforeSeq ?? null}
          hotSinceSeq={summary.effectiveHotSinceSeq}
          computedAt={warmSummaryComputedAt ?? null}
          streaming={!!streaming}
          topics={warmSummaryTopics ?? null}
          channelSummaries={warmChannelSummaries}
        />
      </div>
    </Dialog>
  );
}

function FocusMoveDialog({ confirmOpen, setConfirmOpen, setPendingHotSinceSeq, nextHotCount, visibleMessages, removesFromRecent, pendingHotSinceSeq, onSetContextPin }: ConversationFocus["moveProps"]) {
  const close = () => {
    setConfirmOpen(false);
    setPendingHotSinceSeq(null);
  };
  return (
    <Dialog open={confirmOpen} onClose={close} size="sm" align="center" dismissOnBackdrop={false}>
      <h4 className="text-sm font-semibold text-fg">Move conversation focus here?</h4>
      <p className="text-xs text-fg-muted leading-relaxed">
        Start a new conversation context from this point. New replies will prioritize recent messages below this line.
      </p>
      {nextHotCount !== null && (
        <p className="text-[11px] text-fg-faint">
          Recent in focus: {nextHotCount} loaded message{nextHotCount === 1 ? "" : "s"}; earlier loaded summary: {Math.max(0, visibleMessages.length - nextHotCount)}.
        </p>
      )}
      {removesFromRecent && (
        <p className="text-[11px] text-amber-600 dark:text-amber-400">
          This reduces recent in-focus messages. You can drag upward later to add history back.
        </p>
      )}
      <div className="flex justify-end gap-2 pt-1">
        <button type="button" onClick={close} className="px-3 py-1.5 text-xs text-fg-subtle hover:text-fg transition-colors">
          Cancel
        </button>
        <button
          type="button"
          onClick={() => {
            if (pendingHotSinceSeq !== null && onSetContextPin) onSetContextPin(pendingHotSinceSeq);
            close();
          }}
          className="px-3 py-1.5 rounded-md text-xs border border-accent/40 bg-accent text-white hover:opacity-95 transition-opacity"
        >
          Move focus
        </button>
      </div>
    </Dialog>
  );
}

function TranscriptEmptyState({ loadingMessages, displayMessages, streamingContent, streaming, visibleMessages, hiddenCount, reset }: Pick<Props, "streamingContent" | "streaming"> & {
  loadingMessages: boolean;
  displayMessages: Message[];
  visibleMessages: Message[];
  hiddenCount: number;
  reset: () => void;
}) {
  if (streamingContent || streaming) return null;
  if (loadingMessages) {
    return displayMessages.length === 0 ? (
      <div role="status" className="flex items-center justify-center h-full text-fg-faint text-sm select-none">
        Loading conversation…
      </div>
    ) : null;
  }
  if (visibleMessages.length > 0) return null;
  return (
    <div className="flex items-center justify-center h-full text-fg-faint text-sm select-none">
      {displayMessages.length === 0 ? (
        <span>Send a message to begin</span>
      ) : (
        <div className="flex flex-col items-center gap-2 text-center px-4">
          <span>{hiddenCount} message{hiddenCount === 1 ? " is" : "s are"} hidden by filters</span>
          <button
            type="button"
            onClick={reset}
            className="control-tap text-xs px-2.5 py-1 rounded-md border border-border bg-surface-2 text-fg-muted hover:text-fg hover:bg-surface-3 transition-colors"
          >
            Show all messages
          </button>
        </div>
      )}
    </div>
  );
}

// ADR-0042 — the divider lives inside the message stream so it scrolls with content.
function FocusedHistoryRows({ effectiveHotSinceSeq, boundaryIndexFor, visibleMessages, warmSummarySourceMessages, warmSummarySourceChars, warmSummary, lineStatsForHotSince, warmSummaryPending, summaryFresh, onSetContextPin, isDraggingFocus, streaming, handleBoundaryClick, handleBoundaryPointerDown, handleBoundaryPointerMove, handleBoundaryPointerUp, handleBoundaryPointerCancel, historyRows }: ConversationFocus["boundaryProps"] & Pick<Props, "warmSummarySourceMessages" | "warmSummarySourceChars" | "warmSummary" | "onSetContextPin" | "streaming"> & {
  visibleMessages: Message[];
  warmSummaryPending: boolean;
  historyRows: (JSX.Element | null)[];
}) {
  if (effectiveHotSinceSeq === null) return historyRows;
  const boundaryIndex = boundaryIndexFor(effectiveHotSinceSeq);
  if (boundaryIndex < 0) return historyRows;
  const pinAfterAll = visibleMessages.length > 0 && boundaryIndex === visibleMessages.length;
  return [
    ...historyRows.slice(0, boundaryIndex),
    <div
      key={pinAfterAll ? "boundary-tail" : `boundary-${visibleMessages[boundaryIndex].id}`}
      id={`context-boundary-${effectiveHotSinceSeq}`}
      data-focus-boundary="1"
      data-boundary-seq={effectiveHotSinceSeq}
    >
      <ContextBoundaryDivider
        sourceMessages={warmSummarySourceMessages ?? null}
        sourceChars={warmSummarySourceChars ?? null}
        summaryChars={warmSummary ? warmSummary.length : null}
        lineStats={lineStatsForHotSince(effectiveHotSinceSeq)}
        updating={warmSummaryPending && !summaryFresh}
        draggable={!!onSetContextPin}
        hidden={isDraggingFocus}
        disabled={!!streaming}
        onClick={handleBoundaryClick}
        onPointerDown={handleBoundaryPointerDown}
        onPointerMove={handleBoundaryPointerMove}
        onPointerUp={handleBoundaryPointerUp}
        onPointerCancel={handleBoundaryPointerCancel}
      />
    </div>,
    ...historyRows.slice(boundaryIndex),
  ];
}

function categoryFilterKey(category: Message["category"]): MessageFilterKey | null {
  switch (category) {
    case "scheduled_task":
    case "watcher":
    case "bridge":
    case "extension":
    case "page_capture":
    case "synthetic":
      return category;
    default:
      return null;
  }
}

function useMessageControls(hasTopControls: boolean) {
  const topControlsRef = useRef<HTMLDivElement>(null);
  const [topControlsHeight, setTopControlsHeight] = useState(0);
  const [topControlsOpen, setTopControlsOpen] = useState(false);
  const topControlsId = useId();
  useLayoutEffect(() => {
    const controls = topControlsRef.current;
    if (!controls) return;
    const measure = () => setTopControlsHeight(controls.getBoundingClientRect().height);
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(controls);
    return () => observer.disconnect();
  }, [hasTopControls]);

  return { hasTopControls, topControlsRef, topControlsHeight, topControlsOpen, setTopControlsOpen, topControlsId };
}

function FocusDragOverlay({ showScrollButton, scrollToBottom, isDraggingFocus, dragGuideRef, dragGuideStatsRef, lineStatsForHotSince, effectiveHotSinceSeq }: ConversationFocus["overlayProps"] & {
  showScrollButton: boolean;
  scrollToBottom: () => void;
}) {
  return (
    <>
      {showScrollButton && (
        <button
          onClick={scrollToBottom}
          style={{ bottom: "calc(var(--chat-controls-height) + 1rem)" }}
          className="absolute right-4 p-2 rounded-full bg-accent/40 hover:bg-accent/80 text-white backdrop-blur-sm shadow-md transition-[opacity,transform,background-color] animate-in fade-in slide-in-from-bottom-2 duration-200 z-20"
          title="Auto-scroll paused — resume at latest message"
          aria-label="Resume auto-scroll to latest message"
        >
          <ArrowDown size={18} />
        </button>
      )}
      {isDraggingFocus && (
        <div ref={dragGuideRef} className="pointer-events-none absolute left-4 right-4 z-50 opacity-0" style={{ transform: "translateY(0px)" }}>
          <div className="h-[2px] bg-gradient-to-r from-transparent via-accent to-transparent opacity-95 shadow-[0_0_8px_rgba(59,130,246,0.55)]" />
          <span
            ref={dragGuideStatsRef}
            className="absolute right-1 top-1/2 -translate-y-1/2 text-[10px] text-fg-faint bg-surface/75 px-1.5 rounded border border-border/60"
          >
            {lineStatsForHotSince(effectiveHotSinceSeq)}
          </span>
        </div>
      )}
    </>
  );
}

const MASK_GRADIENT = "linear-gradient(to top, black 0%, rgba(0,0,0,0.88) 72%, rgba(0,0,0,0.32) 90%, transparent 100%)";
const MASK_BACKDROP = "grayscale(0.5) saturate(0.18) contrast(0.98)";

function WarmHistoryMask({ dragMaskRef }: { dragMaskRef: Ref<HTMLDivElement> }) {
  return (
    <div
      ref={dragMaskRef}
      className="pointer-events-none absolute left-0 right-0 top-0 z-40 opacity-0 transition-opacity duration-75"
      style={{
        transform: "translateY(0px)",
        height: "0px",
        background: "linear-gradient(to top, rgba(82,82,91,0.24) 0%, rgba(82,82,91,0.2) 22%, rgba(82,82,91,0.14) 48%, rgba(82,82,91,0.08) 72%, rgba(82,82,91,0.03) 88%, rgba(82,82,91,0) 100%)",
        borderBottom: "0",
        backdropFilter: MASK_BACKDROP,
        WebkitBackdropFilter: MASK_BACKDROP,
        maskImage: MASK_GRADIENT,
        WebkitMaskImage: MASK_GRADIENT,
      }}
    />
  );
}
