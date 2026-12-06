import { useCallback, useMemo } from "react";
import type { AgentConfig, ContentPart, ModelConfig, PendingAction } from "@/api/types";
import { type ChatQueueApi } from "./useChatQueue";
import { requestLiveSpeech } from "./auto-speak";
import { buildProposalResponseMessage } from "@/lib/proposals/response-message";
import type { ChatRunOptions } from "./chat-helpers";
import { preflightMedia } from "@/lib/agents/media/client-preflight";
import { confirmAction } from "@/lib/ui/confirm";
import { pushErrorToast } from "@/lib/ui/error-report";

interface Params {
  agentId: string | null;
  // Resolves false when there was nothing to steer (caller falls back to queue-and-abort).
  steerRun: (text: string) => Promise<boolean>;
  attachments: ContentPart[];
  setAttachments: React.Dispatch<React.SetStateAction<ContentPart[]>>;
  queue: ChatQueueApi;
  launchRun: (text: string, atts: ContentPart[], options?: ChatRunOptions) => Promise<void>;
  stopStreaming: () => void;
  streaming: boolean;
  onCompact: () => Promise<void>;
  pendingAutoSpeakRef: React.MutableRefObject<boolean>;
  agentConfig: AgentConfig | null;
  /** Saved model rows, for the explicit-model media preflight. */
  models?: ModelConfig[];
}

export function useChatSubmitHandlers({ agentId, steerRun, attachments, setAttachments, queue, launchRun, stopStreaming, streaming, onCompact, pendingAutoSpeakRef, agentConfig, models }: Params) {
  // Explicit agent model only. With automatic routing the server picks a
  // compatible candidate; the server gate remains authoritative either way.
  const preflightAttachments = useCallback(async (atts: ContentPart[]): Promise<boolean> => {
    if (atts.length === 0 || !agentConfig?.model_config_name || !models?.length) return true;
    const model = models.find((row) => row.name === agentConfig.model_config_name);
    if (!model) return true;
    const result = preflightMedia(model, atts);
    if (result.status === "ok") return true;
    if (result.status === "blocked") {
      pushErrorToast({
        title: "Attachments aren't supported by this model",
        error: new Error(result.message),
        context: { panel: "chat", action: "media_preflight", model: model.name },
      });
      return false;
    }
    return confirmAction({
      title: "Model capability is unknown",
      message: result.message ?? "The selected model's media capability is unknown.",
      confirmLabel: "Send anyway",
      cancelLabel: "Choose another model",
      destructive: true,
    });
  }, [agentConfig, models]);


  // ADR-0080 — send when idle, steer when streaming (the run is not aborted). Attachments
  // can't ride the steering channel, so they queue and abort.
  const handleSubmit = useCallback(async (rawInput: string) => {
    let msg = rawInput.trim();
    if (!msg || !agentId) return;
    if (msg.toLowerCase() === "/new") { await onCompact(); return; }
    // /btw is intent flavor — strip the prefix so the agent never sees it.
    if (msg.toLowerCase().startsWith("/btw ")) {
      msg = msg.slice(5).trim();
      if (!msg) return;
    }
    const atts = attachments;
    if (!(await preflightAttachments(atts))) return;
    setAttachments([]);
    if (queue.isReady()) { await launchRun(msg, atts); return; }
    if (streaming && atts.length === 0 && await steerRun(msg)) return;
    queue.prepend(msg, atts);
    if (streaming) stopStreaming();
  }, [agentId, attachments, launchRun, onCompact, preflightAttachments, queue, setAttachments, steerRun, stopStreaming, streaming]);

  // Ctrl/Cmd+Enter always appends and never aborts; idle with an empty queue just sends.
  const handleQueue = useCallback(async (rawInput: string) => {
    const msg = rawInput.trim();
    if (!msg || !agentId) return;
    if (msg.toLowerCase() === "/new" || msg.toLowerCase().startsWith("/btw ")) {
      await handleSubmit(rawInput);
      return;
    }
    const atts = attachments;
    if (!(await preflightAttachments(atts))) return;
    setAttachments([]);
    if (queue.isReady()) { await launchRun(msg, atts); return; }
    queue.enqueue(msg, atts);
  }, [agentId, attachments, handleSubmit, launchRun, preflightAttachments, queue, setAttachments]);

  const handleVoiceTranscript = useCallback((text: string) => {
    const msg = text.trim();
    if (!msg || !agentId) return;
    if (agentConfig?.voice_auto_speak !== false) {
      pendingAutoSpeakRef.current = true;
      // Read this reply as it streams instead of waiting for the last token.
      requestLiveSpeech();
    }
    // A spoken turn lets the system prompt shape the reply for listening.
    const options: ChatRunOptions = { messageMetadata: { voice_input: true } };
    if (queue.isReady()) { void launchRun(msg, [], options); return; }
    queue.enqueue(msg, [], options);
  }, [agentConfig?.voice_auto_speak, agentId, launchRun, pendingAutoSpeakRef, queue]);

  const handleRetryMessage = useCallback(async (text: string, atts: ContentPart[]) => {
    const msg = text.trim();
    if (!msg || !agentId) return;
    if (!(await preflightAttachments(atts))) return;
    queue.retry(msg, atts);
  }, [agentId, preflightAttachments, queue]);

  const handleProposalResolved = useCallback(async (action: PendingAction) => {
    if (!agentId || action.agent_id !== agentId) throw new Error("Proposal belongs to a different agent");
    const message = buildProposalResponseMessage(action);
    const options: ChatRunOptions = { messageMetadata: { hidden_from_chat: true } };
    if (queue.isReady()) { await launchRun(message, [], options); return; }
    queue.enqueue(message, [], options);
  }, [agentId, launchRun, queue]);

  // Memoized projection so queued bubbles don't re-reconcile on every delta.
  const queuedMessages = useMemo(
    () => queue.queue.map((q) => ({
      id: q.id,
      text: q.options?.messageMetadata?.hidden_from_chat ? "Continue after your response" : q.text,
      attachmentCount: q.attachments.length,
    })),
    [queue.queue],
  );

  return { handleSubmit, handleQueue, handleVoiceTranscript, handleRetryMessage, handleProposalResolved, queuedMessages };
}
