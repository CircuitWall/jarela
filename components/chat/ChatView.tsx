"use client";
import { useCallback, useLayoutEffect, useRef, useState } from "react";
import type { Dispatch, RefObject, SetStateAction } from "react";
import { api } from "@/api/client";
import type { AgentConfig, ContentPart, Message, PendingAction } from "@/api/types";
import { useModels } from "@/hooks/useModels";
import { useSSE } from "@/hooks/useSSE";
import { useMessageFilters } from "@/hooks/useMessageFilters";
import { clearFirstRunChatKickoff, useAppContext } from "@/contexts/AppContext";
import { useTrackLoading, useActivityWhile } from "@/lib/ui/loading";
import { pushToast } from "@/lib/ui/toasts";
import { pushErrorToast } from "@/lib/ui/error-report";
import { ApprovalsBanner } from "@/components/proposals/ApprovalsBanner";
import { AuthErrorBanner } from "./AuthErrorBanner";
import { InputBar } from "./InputBar";
import { MessageList } from "./MessageList";
import { IdleCompactionChoice } from "./IdleCompactionChoice";
import { applyThreadMeta, compactionOutcomeToast, makeQueuedId, parseWarmSummaryTopics, type CompactionOutcome } from "./chat-helpers";
import { useChatErrorReporting } from "./useChatErrorReporting";
import { useChatQueue, type ChatQueueApi } from "./useChatQueue";
import { useThreadCrossDeviceSync } from "./useThreadCrossDeviceSync";
import { useThreadData } from "./useThreadData";
import { useThreadMetadataPolling } from "./useThreadMetadataPolling";
import { useThreadActivity } from "./useThreadActivity";
import { useUserProfileAndAgent } from "./useUserProfileAndAgent";
import { composerPlaceholder, finalizeRunFromServer } from "./chat-run-utils";
import { useChatSubmitHandlers } from "./useChatSubmitHandlers";
import { useIdleCompactionChoice } from "./useIdleCompactionChoice";
import { useFirstRunChatKickoff } from "./useFirstRunChatKickoff";
import { isMarkedFirstRunThread, useIsFirstRunThread } from "@/lib/ui/first-run-thread";

const IDLE_COMPACTION_POLL_MS = 1_500;
const IDLE_COMPACTION_WAIT_MS = 10 * 60 * 1_000;

type ThreadData = ReturnType<typeof useThreadData>;
type Sse = ReturnType<typeof useSSE>;
type AttachFn = (id: string, quietActivity?: boolean) => Promise<unknown>;

interface Props {
  threadId: string | null;
  agentId: string | null;
  sessionLoading?: boolean;
  sessionError?: string | null;
  onMessageSent: () => void;
}

export function ChatView({ threadId, agentId, sessionLoading, sessionError, onMessageSent }: Props) {
  const { state, dispatch } = useAppContext();
  const hideInternalOperations = useIsFirstRunThread(threadId);
  const [attachments, setAttachments] = useState<ContentPart[]>([]);
  const { models } = useModels();
  const { controlsRef, controlsHeight } = useComposerOverlay();

  const [compacting, setCompacting] = useState(false);
  const { userProfile, profileLoading, agentConfig, agentConfigLoading } = useUserProfileAndAgent(agentId);
  // ADR-0044 — one filter instance keeps the chips and the next run's channel set in sync.
  const messageFilters = useMessageFilters(agentConfig?.id ?? null);

  // attach() comes from useSSE, called later; the ref bridges it into useThreadData's effect.
  const attachRef = useRef<AttachFn | null>(null);
  const stableAttach = useCallback(
    (id: string) => attachRef.current?.(id, isMarkedFirstRunThread(id)) ?? Promise.resolve(undefined),
    [],
  );
  const thread = useThreadData({ threadId, attach: stableAttach });
  const currentThreadMessages = thread.messagesThreadId === threadId ? thread.messages : [];

  const { pendingAutoSpeakRef, drainQueueRef, queueApiRef, sse } = useChatRunCompletion({ threadId, thread, onMessageSent, attachRef });

  // The server flag keeps a /compact started before an agent switch (remount) visible.
  const sessionCompacting = compacting || thread.manualCompactionPending;

  const { backgroundCompaction, currentThreadIdRef } = useChatSynchronization({ threadId, stableAttach, sse, thread, sessionCompacting, sessionError, agentId });

  useChatProgress({ sessionLoading, sse, sessionCompacting, thread, agentConfigLoading, backgroundCompaction, profileLoading });

  const { launchRun, steerRun } = useChatRunActions({ threadId, thread, messageFilters, hideInternalOperations, sse, state, queueApiRef });

  const queue = useChatQueue({ threadId, streaming: sse.streaming, compacting: sessionCompacting, launchRun });
  queueApiRef.current = queue;
  drainQueueRef.current = queue.drainQueueRef.current;

  const { handleCompact } = useChatCompaction({ agentId, threadId, setCompacting, currentThreadIdRef, thread, queue });

  const { handleSubmit, handleQueue, handleVoiceTranscript, handleRetryMessage, handleProposalResolved, queuedMessages } = useChatSubmitHandlers({
    agentId,
    steerRun,
    attachments,
    setAttachments,
    queue,
    launchRun,
    stopStreaming: sse.stop,
    streaming: sse.streaming,
    onCompact: handleCompact,
    pendingAutoSpeakRef,
    agentConfig,
    models,
  });
  const { retryWithHiddenPrevious } = useRetryWithHiddenPrevious({ thread, threadId, agentId, handleRetryMessage });

  useFirstRunChatKickoff({
    kickoff: state.firstRunChatKickoff,
    activeTab: state.activeTab,
    agentId,
    threadId,
    sessionLoading: !!sessionLoading,
    messagesLoading: thread.messagesLoading,
    messageCount: currentThreadMessages.length,
    submit: (message, options) => launchRun(message, [], options),
    onConsumed: () => {
      clearFirstRunChatKickoff();
      dispatch({ type: "SET_FIRST_RUN_CHAT_KICKOFF", kickoff: null });
    },
    onError: (error) => pushErrorToast({
      title: "Could not start the setup chat",
      error,
      context: { panel: "chat", action: "first_run_onboarding", agent_id: agentId, thread_id: threadId },
    }),
  });

  return (
    <div className="relative flex h-full min-h-0 w-full min-w-0 flex-col">
      <MessageList
        bottomOverlayHeight={controlsHeight}
        threadId={threadId}
        messages={currentThreadMessages}
        loadingMessages={!!sessionLoading || thread.messagesLoading}
        steeredSegments={sse.steeredSegments}
        agentConfig={agentConfig}
        userProfile={userProfile}
        // Live content outlives `streaming=false` until handleDone swaps in the persisted row.
        streamingContent={sse.streamingContent || undefined}
        thinkingContent={sse.thinkingContent || undefined}
        toolEvents={sse.toolEvents.length ? sse.toolEvents : undefined}
        hasMore={thread.hasMore}
        loadingMore={thread.loadingMore}
        onLoadMore={thread.loadOlder}
        queuedMessages={queuedMessages}
        onRemoveQueued={queue.removeQueued}
        hotSinceSeq={thread.hotSinceSeq}
        warmSummary={thread.warmSummary}
        warmSummaryBeforeSeq={thread.warmSummaryBeforeSeq}
        warmSummaryComputedAt={thread.warmSummaryComputedAt}
        warmSummarySourceMessages={thread.warmSummarySourceMessages}
        warmSummarySourceChars={thread.warmSummarySourceChars}
        warmSummaryTopics={thread.warmSummaryTopics}
        warmChannelSummaries={thread.warmChannelSummaries}
        warmSummaryPending={thread.warmSummaryPending}
        compactionPending={thread.compactionPending || sessionCompacting}
        onSetContextPin={thread.setContextPin}
        streaming={sse.streaming}
        contextWindowTokens={thread.contextWindowTokens}
        onRetryMessage={retryWithHiddenPrevious}
        filters={messageFilters.filters}
        hideInternalOperations={hideInternalOperations}
        onToggleFilter={messageFilters.toggle}
        onResetFilters={messageFilters.reset}
      />

      <ChatComposerControls {...{
        controlsRef, agentId, handleProposalResolved, sse, attachments, setAttachments,
        handleSubmit, handleQueue, agentConfig, handleVoiceTranscript, sessionCompacting, sessionLoading,
        thread, threadId, currentThreadIdRef, currentThreadMessages,
        idleChoiceEnabled: !!threadId && !hideInternalOperations && !thread.messagesLoading && !sessionLoading
          && !sse.streaming && !sessionCompacting && !thread.compactionPending && !thread.warmSummaryPending
          // ADR-0135 — only ask when the server does not own idle compaction (dreaming off).
          && thread.dreamingEnabled === false,
      }} />
    </div>
  );
}

function useComposerOverlay() {
  const controlsRef = useRef<HTMLDivElement>(null);
  const [controlsHeight, setControlsHeight] = useState(0);
  useLayoutEffect(() => {
    const controls = controlsRef.current;
    if (!controls) return;
    const measure = () => setControlsHeight(controls.getBoundingClientRect().height);
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(controls);
    return () => observer.disconnect();
  }, []);
  return { controlsRef, controlsHeight };
}

function useChatRunCompletion({ threadId, thread, onMessageSent, attachRef }: {
  threadId: string | null;
  thread: ThreadData;
  onMessageSent: () => void;
  attachRef: RefObject<AttachFn | null>;
}) {
  // Armed by a voice turn so handleDone hands the newest reply to auto-speak.
  const pendingAutoSpeakRef = useRef(false);
  // handleDone needs useSSE's clearers before the hook returns them.
  const clearStreamingRef = useRef<() => void>(() => { });
  const clearToolEventsRef = useRef<() => void>(() => { });
  const drainQueueRef = useRef<() => void>(() => { });
  const queueApiRef = useRef<ChatQueueApi | null>(null);

  const handleDone = useCallback(() => {
    if (!threadId) return;
    finalizeRunFromServer({
      threadId,
      messagesRef: thread.messagesRef,
      setMessages: thread.setMessages,
      setHasMore: thread.setHasMore,
      applyMeta: thread.metaApplier,
      clearStreaming: () => {
        clearStreamingRef.current();
        clearToolEventsRef.current();
      },
      pendingAutoSpeakRef,
    }).finally(() => drainQueueRef.current());
    onMessageSent();
    // hook setters/refs are stable; intentionally exclude `thread`.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [threadId, onMessageSent]);

  const sse = useSSE(handleDone);
  attachRef.current = sse.attach;
  clearStreamingRef.current = sse.clearStreamingContent;
  clearToolEventsRef.current = sse.clearToolEvents;
  return { pendingAutoSpeakRef, drainQueueRef, queueApiRef, sse };
}

function useChatRunActions({ threadId, thread, messageFilters, hideInternalOperations, sse, state, queueApiRef }: {
  threadId: string | null;
  thread: ThreadData;
  messageFilters: ReturnType<typeof useMessageFilters>;
  hideInternalOperations: boolean;
  sse: Sse;
  state: ReturnType<typeof useAppContext>["state"];
  queueApiRef: RefObject<ChatQueueApi | null>;
}) {
  // Fires one message; used by direct submit and by the queue drain.
  const launchRun = useCallback(async (
    text: string,
    atts: ContentPart[],
    options?: { quiet?: boolean; messageMetadata?: Record<string, unknown> },
  ) => {
    if (!threadId) return;
    const optId = `opt-${makeQueuedId("")}`;
    const optimisticContent = atts.length ? JSON.stringify([{ type: "text" as const, text }, ...atts]) : text;
    thread.setMessages((p) => [
      ...p,
      { id: optId, role: "user", content: optimisticContent, created_at: new Date().toISOString(), status: 'pending', metadata: options?.messageMetadata ?? null },
    ]);
    // ADR-0044 — shown automation-channel chips double as this turn's channel set.
    const activeChannels = (["scheduled_task", "watcher", "bridge"] as const).filter((key) => messageFilters.filters[key]);
    const quietRun = !!options?.quiet || hideInternalOperations;
    const { accepted } = await sse.start(
      threadId,
      text,
      { filters: { include_tools: !quietRun, include_thinking: !quietRun }, ui_experience_mode: state.experienceMode },
      atts.length ? atts : undefined,
      activeChannels,
      thread.hotSinceSeqForRun,
      options?.messageMetadata,
      quietRun,
    );
    if (!accepted) {
      // Another run is in flight (other tab/device): roll back and re-queue for the next drain.
      thread.setMessages((p) => p.filter((m) => m.id !== optId));
      queueApiRef.current?.prepend(text, atts, options);
      return;
    }
    // Persisted but still unconfirmed until fetched back, so reconciliation promotes it in place.
    thread.setMessages((p) => p.map((m) => (m.id === optId ? { ...m, status: 'sent' } : m)));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [threadId, sse, state.experienceMode, messageFilters.filters]);

  // ADR-0080 — hand a mid-run message to the streaming agent. Arm before the PATCH so a racing
  // `done` is still caught; arming alone never splits the live bubble.
  const steerRun = useCallback(async (text: string): Promise<boolean> => {
    if (!threadId) return false;
    const optId = `opt-${makeQueuedId("")}`;
    const requestId = globalThis.crypto.randomUUID();
    sse.armSteeredContinuation(optId);
    thread.setMessages((p) => [
      ...p,
      { id: optId, role: "user", content: text, created_at: new Date().toISOString(), status: 'steering' },
    ]);
    try {
      const { steered } = await api.threads.steerRun(threadId, text, requestId);
      if (steered) return true;
      thread.setMessages((p) => p.filter((m) => m.id !== optId));
      sse.rollbackSteeredSegment(optId);
      return false;
    } catch (error) {
      thread.setMessages((p) => p.map((m) => m.id === optId ? { ...m, status: 'steering_uncertain' } : m));
      sse.rollbackSteeredSegment(optId);
      pushErrorToast({
        title: "Couldn't confirm whether your message was delivered",
        error,
        context: { panel: "chat", action: "steer", thread_id: threadId },
      });
      return true;
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [threadId]);

  return { launchRun, steerRun };
}

function useRetryWithHiddenPrevious({ thread, threadId, agentId, handleRetryMessage }: {
  thread: ThreadData;
  threadId: string | null;
  agentId: string | null;
  handleRetryMessage: (text: string, atts: ContentPart[]) => void;
}) {
  const setThreadMessages = thread.setMessages;

  const retryWithHiddenPrevious = useCallback(async (text: string, atts: ContentPart[], messageId?: string) => {
    if (messageId && threadId) {
      setThreadMessages((current) => current.map((message) => message.id === messageId
        ? { ...message, metadata: { ...message.metadata, hidden_from_chat: true } }
        : message));
      try {
        await api.threads.setMessageHiddenFromChat(threadId, messageId, true);
      } catch (error) {
        pushErrorToast({
          title: "Could not hide the previous attempt",
          error,
          context: { panel: "chat", action: "message.hide_for_retry", agent_id: agentId, thread_id: threadId },
        });
      }
    }
    handleRetryMessage(text, atts);
  }, [agentId, handleRetryMessage, setThreadMessages, threadId]);

  return { retryWithHiddenPrevious };
}

function useChatCompaction({ agentId, threadId, setCompacting, currentThreadIdRef, thread, queue }: {
  agentId: string | null;
  threadId: string | null;
  setCompacting: Dispatch<SetStateAction<boolean>>;
  currentThreadIdRef: RefObject<string | null>;
  thread: ThreadData;
  queue: ReturnType<typeof useChatQueue>;
}) {
  async function handleCompact() {
    if (!agentId) return;
    const notifyCompaction = (result: CompactionOutcome) => {
      pushToast({ ...compactionOutcomeToast(result), source: "system", sourceLabel: "Chat", agent_id: agentId, thread_id: threadId, ttl: 5000, dedupeKey: `compact:${agentId}` });
    };
    setCompacting(true);
    try {
      const result = await api.agents.compact(agentId, { resetContext: true });
      // Never apply the result to a thread the user switched to meanwhile.
      const compactedThreadId = threadId;
      const stillCurrent = () => compactedThreadId !== null && currentThreadIdRef.current === compactedThreadId;
      if (result.compacted && compactedThreadId !== null && stillCurrent()) {
        // Mirror the moved pin and fresh warm summary in place without wiping the transcript.
        thread.metaApplier.setHotSince(result.hot_since ?? null);
        thread.metaApplier.setHotSinceSeq(result.hot_since_seq ?? null);
        thread.metaApplier.setWarmSummary(result.warm_summary ?? null);
        thread.metaApplier.setWarmSummaryBefore(result.warm_summary_before ?? null);
        thread.metaApplier.setWarmSummaryBeforeSeq(result.warm_summary_before_seq ?? null);
        thread.metaApplier.setWarmSummaryComputedAt(result.warm_summary_computed_at ?? null);
        thread.metaApplier.setWarmSummarySourceMessages(result.warm_summary_source_messages ?? null);
        thread.metaApplier.setWarmSummarySourceChars(result.warm_summary_source_chars ?? null);
        thread.metaApplier.setWarmSummaryTopics?.(parseWarmSummaryTopics(result.warm_summary_topics));
        // Channel recaps come only with the thread metadata.
        void api.threads.metadata(compactedThreadId)
          .then((d) => { if (stillCurrent()) applyThreadMeta(thread.metaApplier, d); })
          .catch((err) => console.error("compaction metadata refresh failed", err));
      }
      notifyCompaction(result);
    } catch (err) {
      pushErrorToast({ title: "Compaction failed", error: err, context: { panel: "chat", action: "compact", agent_id: agentId } });
    } finally {
      setCompacting(false);
      queue.drainQueueRef.current();
    }
  }

  return { handleCompact };
}

function useChatProgress({ sessionLoading, sse, sessionCompacting, thread, agentConfigLoading, backgroundCompaction, profileLoading }: {
  sessionLoading: boolean | undefined;
  sse: Sse;
  sessionCompacting: boolean;
  thread: ThreadData;
  agentConfigLoading: boolean;
  backgroundCompaction: "manual" | "auto" | "refresh" | null;
  profileLoading: boolean;
}) {
  useTrackLoading(!!sessionLoading);
  useTrackLoading(sse.streaming);
  useTrackLoading(sessionCompacting);
  useTrackLoading(thread.loadingMore);
  useTrackLoading(thread.messagesLoading);
  useTrackLoading(agentConfigLoading);

  useActivityWhile(sessionCompacting, "Compacting session…");
  useActivityWhile(backgroundCompaction === "auto", "Compacting earlier messages…");
  useActivityWhile(backgroundCompaction === "refresh", "Updating summary…");
  useActivityWhile(thread.messagesLoading, "Loading chat history…");
  useActivityWhile(agentConfigLoading, "Loading agent…");
  useActivityWhile(profileLoading, "Loading profile…");
}

function useChatSynchronization({ threadId, stableAttach, sse, thread, sessionCompacting, sessionError, agentId }: {
  threadId: string | null;
  stableAttach: (id: string) => Promise<unknown>;
  sse: Sse;
  thread: ThreadData;
  sessionCompacting: boolean;
  sessionError: string | null | undefined;
  agentId: string | null;
}) {
  const activity = useThreadActivity({
    threadId,
    attach: stableAttach,
    isLive: sse.isLive,
    lastSettledAt: sse.lastSettledAt,
    metaApplier: thread.metaApplier,
  });
  // Background compaction outside a run has no stream, so label it from polled activity.
  const backgroundCompaction = !sse.streaming && !sessionCompacting ? activity?.compaction?.kind ?? null : null;

  useChatErrorReporting({ sessionError, streamError: sse.error, authError: sse.authError, agentId, threadId });

  const streamingRef = useRef(false);
  streamingRef.current = sse.streaming;
  const currentThreadIdRef = useRef(threadId);
  currentThreadIdRef.current = threadId;

  useThreadMetadataPolling(
    threadId,
    sse.streaming || thread.warmSummaryPending || thread.compactionPending || thread.manualCompactionPending,
    thread.metaApplier,
  );

  useThreadCrossDeviceSync({
    threadId,
    streamingRef,
    messagesRef: thread.messagesRef,
    setMessages: thread.setMessages,
    setHasMore: thread.setHasMore,
    applyMeta: thread.metaApplier,
  });

  return { backgroundCompaction, currentThreadIdRef };
}

function ChatComposerControls({ controlsRef, agentId, handleProposalResolved, sse, attachments, setAttachments, handleSubmit, handleQueue, agentConfig, handleVoiceTranscript, sessionCompacting, sessionLoading, thread, threadId, currentThreadIdRef, currentThreadMessages, idleChoiceEnabled }: {
  controlsRef: RefObject<HTMLDivElement | null>;
  agentId: string | null;
  handleProposalResolved: (action: PendingAction) => Promise<void>;
  sse: Sse;
  attachments: ContentPart[];
  setAttachments: Dispatch<SetStateAction<ContentPart[]>>;
  handleSubmit: (rawInput: string) => Promise<void>;
  handleQueue: (rawInput: string) => Promise<void>;
  agentConfig: AgentConfig | null;
  handleVoiceTranscript: (text: string) => void;
  sessionCompacting: boolean;
  sessionLoading: boolean | undefined;
  thread: ThreadData;
  threadId: string | null;
  currentThreadIdRef: RefObject<string | null>;
  currentThreadMessages: Message[];
  idleChoiceEnabled: boolean;
}) {
  const idleCompaction = useIdleCompactionChoice(threadId, currentThreadMessages, idleChoiceEnabled, {
    hotSinceSeq: thread.hotSinceSeq,
    warmSummaryBeforeSeq: thread.warmSummaryBeforeSeq,
    warmSummaryComputedAt: thread.warmSummaryComputedAt,
  });

  return (
    <div ref={controlsRef} className="chat-controls-overlay absolute inset-x-0 bottom-0 z-30">
      <IdleCompactionChoice
        key={idleCompaction.choiceKey}
        open={idleCompaction.open}
        busy={sse.streaming || sessionCompacting || thread.compactionPending || thread.warmSummaryPending}
        hotMessageCount={idleCompaction.hotMessageCount}
        onAnswer={async (answer) => {
          if (answer === "keep") {
            idleCompaction.resolve();
            return true;
          }
          if (answer !== "compact" || idleCompaction.boundarySeq === null) return false;
          const previousBoundarySeq = thread.hotSinceSeq;
          const requestedBoundarySeq = idleCompaction.boundarySeq;
          const applied = await thread.setContextPin(idleCompaction.boundarySeq);
          if (!applied || !threadId) return false;

          // The pin is accepted before its summary is ready: stay open until metadata settles.
          const deadline = Date.now() + IDLE_COMPACTION_WAIT_MS;
          while (Date.now() < deadline) {
            await new Promise((resolve) => window.setTimeout(resolve, IDLE_COMPACTION_POLL_MS));
            let metadata;
            try {
              metadata = await api.threads.metadata(threadId);
            } catch {
              continue;
            }
            if (currentThreadIdRef.current !== threadId) return false;
            applyThreadMeta(thread.metaApplier, metadata);
            const boundaryMoved = metadata.hot_since_seq !== previousBoundarySeq;
            const requestedBoundaryAlreadyFresh = metadata.hot_since_seq === requestedBoundarySeq
              && metadata.warm_summary_before_seq === metadata.hot_since_seq;
            if (metadata.pending_hot_since_seq == null) {
              if (boundaryMoved || requestedBoundaryAlreadyFresh) {
                idleCompaction.resolve();
                return true;
              }
              return false;
            }
          }
          return false;
        }}
      />
      <ApprovalsBanner agentId={agentId} onResolved={handleProposalResolved} />
      <AuthErrorBanner authError={sse.authError} onDismiss={sse.dismissAuthError} />

      <InputBar
        attachments={attachments}
        onAttachmentsChange={setAttachments}
        onSubmit={handleSubmit}
        onQueue={handleQueue}
        onStop={sse.stop}
        streaming={sse.streaming}
        voiceEnabled={!!agentConfig?.voice_enabled}
        voiceSttEngine={agentConfig?.voice_stt_engine}
        agentId={agentId}
        onVoiceTranscript={handleVoiceTranscript}
        disabled={!agentId}
        placeholder={composerPlaceholder({ compacting: sessionCompacting, sessionLoading: !!sessionLoading, streaming: sse.streaming })}
      />
    </div>
  );
}
