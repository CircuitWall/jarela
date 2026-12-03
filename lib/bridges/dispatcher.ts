import { getOrCreateAgentThread } from "@/lib/stores/threads";
import { getAgentConfig } from "@/lib/stores/agent-configs";
import { getBridge } from "@/lib/stores/bridges";
import { runAgentTurn } from "@/lib/agents/agent-turn";
import { publish as publishNotification } from "@/lib/notifications/bus";
import { resolveRoute } from "./router";
import { formatBridgePrompt } from "./message-role";
import type { BridgeAdapter, InboundMessage } from "./types";
import { errorMessage } from "@/lib/utils/error";
import { QueueExpiredError } from "@/lib/agents/run-queue";
import {
  createAutomationActivity,
  finalizeAutomationActivity,
  updateAutomationActivity,
} from "@/lib/stores/automation-activity";

function resolveDispatchTarget(adapter: BridgeAdapter, msg: InboundMessage) {
  const route = resolveRoute(adapter.bridge_id, msg.remote_jid);
  if (!route) {
    console.log(`[bridge ${adapter.bridge_id}] dropped: no route for ${msg.remote_jid} (${msg.push_name ?? "?"})`);
    return null;
  }
  const agentId = route.agent_id;
  if (!getAgentConfig(agentId)) {
    console.warn(`[bridge ${adapter.bridge_id}] route points at missing agent ${agentId}, dropping`);
    return null;
  }
  return { route, agentId, thread: getOrCreateAgentThread(agentId) };
}

function beginTyping(adapter: BridgeAdapter, remoteJid: string, willReply: boolean): () => void {
  let active = willReply;
  const send = (typing: boolean) => {
    void adapter.sendTyping(remoteJid, typing).catch(() => { /* best-effort */ });
  };
  if (willReply) send(true);
  const timer = setInterval(() => { if (active) send(true); }, 8_000);
  timer.unref?.();
  return () => {
    active = false;
    clearInterval(timer);
    if (willReply) send(false);
  };
}

async function sendBridgeReply(adapter: BridgeAdapter, remoteJid: string, reply: string, willReply: boolean) {
  if (!reply.length || !willReply) return null;
  try {
    await adapter.sendText(remoteJid, reply);
    return null;
  } catch (err) {
    const message = errorMessage(err);
    console.error(`[bridge ${adapter.bridge_id}] sendText failed:`, message);
    return message;
  }
}

/**
 * Handle one inbound message: resolve the route (unrouted → drop), open the
 * agent's one thread (ADR-0141; `history_bridge_key` scopes history per
 * channel), run the turn, and reply through the originating adapter. Never
 * throws — adapter callbacks must not tear down a platform socket.
 */
export async function handleInboundMessage(
  adapter: BridgeAdapter,
  msg: InboundMessage,
): Promise<void> {
  try {
    const target = resolveDispatchTarget(adapter, msg);
    if (!target) return;
    const { route, agentId, thread } = target;
    const chatName = msg.chat_name ?? msg.push_name ?? "unknown";
    const senderJid = msg.sender_jid ?? msg.participant_jid ?? msg.remote_jid;
    const senderName = msg.sender_name ?? msg.push_name ?? senderJid;
    const silent = route.silent_mode === 1;
    const willReply = !silent && msg.role === route.respond_to;
    const activity = createAutomationActivity({
      threadId: thread.thread_id,
      sourceKind: "bridge",
      sourceId: `${adapter.bridge_id}:${msg.remote_jid}`,
      label: `Message from ${senderName}`,
      state: "checking",
      detail: msg.text,
    });
    const publishActivity = () => {
      publishNotification({
        type: "automation_activity",
        thread_id: thread.thread_id,
        agent_id: agentId,
        ts: Date.now(),
      });
    };
    publishActivity();
    const promptText = formatBridgePrompt({
      bridge_id: adapter.bridge_id,
      chat_id: msg.remote_jid,
      chat_name: chatName,
      is_group: msg.is_group,
      role: msg.role,
      sender_id: senderJid,
      sender_name: senderName,
      chat_link: adapter.chatLink?.(msg.remote_jid) ?? null,
      timestamp: msg.timestamp,
      text: msg.text,
      silent,
      event: msg.event,
    });
    const bridgeConversation = {
      key: `${adapter.bridge_id}:${msg.remote_jid}`,
      bridge_id: adapter.bridge_id,
      chat_id: msg.remote_jid,
    };
    // The delivery channel tells the agent it is answering on e.g. WhatsApp.
    const bridge = getBridge(adapter.bridge_id);
    // Typing runs outside the queue so users see "thinking" while queued.
    const stopTyping = beginTyping(adapter, msg.remote_jid, willReply);

    let result: Awaited<ReturnType<typeof runAgentTurn>>;
    try {
      result = await runAgentTurn({
        thread_id: thread.thread_id,
        queue_source: "bridge",
        message: promptText,
        attachments: msg.attachments,
        user_category: "bridge",
        assistant_category: "bridge",
        user_message_metadata: { bridge_conversation: bridgeConversation },
        assistant_message_metadata: { bridge_conversation: bridgeConversation },
        history_bridge_key: bridgeConversation.key,
        silent,
        queue_lane: willReply ? "interactive" : "background",
        queue_expires_at: willReply ? undefined : Date.now() + 5 * 60_000,
        on_queue_state: (state) => {
          updateAutomationActivity(activity.msg_id, {
            state: state === "queued" ? "queued" : "checking",
          });
          publishActivity();
        },
        delivery_channel: {
          kind: bridge?.kind ?? "bridge",
          name: bridge?.name ?? null,
        },
      });
    } catch (err) {
      if (err instanceof QueueExpiredError) {
        finalizeAutomationActivity(activity.msg_id, { disposition: "expired" });
        publishActivity();
        return;
      }
      finalizeAutomationActivity(activity.msg_id, {
        disposition: "failed",
        error: errorMessage(err),
      });
      publishActivity();
      throw err;
    } finally {
      stopTyping();
    }
    const reply = result.assistantContent.trim();
    const suppressAssistant = result.skippedAssistant;
    const preview = reply.replace(/\s+/g, " ").slice(0, 120);

    // Reply gate: silent_mode AND respond_to must both clear (adapters may re-check silent_mode).
    const sendError = await sendBridgeReply(adapter, msg.remote_jid, reply, willReply);

    finalizeAutomationActivity(activity.msg_id, result.aborted
      ? { disposition: "cancelled" }
      : sendError
      ? { disposition: "failed", error: sendError }
      : {
          disposition: reply.length > 0 && !suppressAssistant ? "action" : "no_action",
          preview: suppressAssistant ? undefined : preview,
        });
    publishActivity();

    if (!silent || !suppressAssistant) {
      publishNotification({
        type: "bridge_message_received",
        bridge_id: adapter.bridge_id,
        remote_jid: msg.remote_jid,
        push_name: msg.push_name,
        is_group: msg.is_group,
        thread_id: thread.thread_id,
        agent_id: agentId,
        preview: suppressAssistant ? "" : preview,
        ts: Date.now(),
      });
    }
  } catch (err) {
    console.error(`[bridge ${adapter.bridge_id}] dispatcher error on ${msg.remote_jid}:`, errorMessage(err));
  }
}
