import { getOrCreateAgentThread } from "@/lib/stores/threads";
import { getAgentConfig } from "@/lib/stores/agent-configs";
import { getBridge, type BridgeRouteRow } from "@/lib/stores/bridges";
import {
  deleteBridgeBatchGroup,
  enqueueBridgeBatchMessage,
  listBridgeBatchMessages,
  listOpenBridgeBatchGroups,
  pruneBridgeBatchMessages,
  type BridgeBatchMessageRow,
} from "@/lib/stores/bridge-batches";
import { getModelParams, resolveRunnableModelConfig } from "@/lib/stores/model-config";
import { runAgentTurn } from "@/lib/agents/agent-turn";
import { publish as publishNotification } from "@/lib/notifications/bus";
import { getOrCreateGlobal } from "@/lib/utils/global-state";
import { resolveRoute } from "./router";
import { formatBridgePrompt } from "./message-role";
import type { BridgeAdapter, InboundMessage } from "./types";
import type { ContentPart } from "@/lib/tools/runtime/types";
import { errorMessage } from "@/lib/utils/error";
import { QueueExpiredError } from "@/lib/agents/run-queue";
import {
  createAutomationActivity,
  finalizeAutomationActivity,
  updateAutomationActivity,
} from "@/lib/stores/automation-activity";
import {
  BRIDGE_BATCH_MAX_MESSAGES,
  bridgeBatchMaxChars,
  type BridgeBatchModel,
} from "./batch-policy";

/* ------------------------------------------------------------------ */
/* Batch scheduler state (globalThis-pinned across dev HMR re-evaluation) */
/* ------------------------------------------------------------------ */

interface BridgeBatchGroupIdentity {
  bridge_id: string;
  remote_jid: string;
  batch_key: string;
  flush_at: string;
}

interface BridgeBatchSchedulerState {
  /** Running adapters by bridge id; resume registers them after `start()`. */
  adapters: Map<string, BridgeAdapter>;
  /** Pending flush timers keyed by (bridge_id, remote_jid, batch_key, flush_at). */
  timers: Map<string, ReturnType<typeof setTimeout>>;
  /** Bounded "no adapter yet" retry counters keyed like `timers`. */
  retries: Map<string, number>;
}

const SCHEDULER_GLOBAL_KEY = "__jarela_bridge_batches";
const BATCH_RETRY_DELAY_MS = 60_000;
const BATCH_MAX_RETRIES = 30;
const BATCH_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

function getSchedulerState(): BridgeBatchSchedulerState {
  return getOrCreateGlobal<BridgeBatchSchedulerState>(SCHEDULER_GLOBAL_KEY, () => ({
    adapters: new Map(),
    timers: new Map(),
    retries: new Map(),
  }));
}

function batchGroupKey(group: BridgeBatchGroupIdentity): string {
  return [group.bridge_id, group.remote_jid, group.batch_key, group.flush_at].join("\u0000");
}

/** Register a running adapter so due batches on it can flush. */
export function registerBridgeAdapter(adapter: BridgeAdapter): void {
  getSchedulerState().adapters.set(adapter.bridge_id, adapter);
}

/** Drop a stopped adapter; due batches retry until it registers again. */
export function unregisterBridgeAdapter(bridge_id: string): void {
  getSchedulerState().adapters.delete(bridge_id);
}

function scheduleBatchTimer(group: BridgeBatchGroupIdentity, delay_ms: number): void {
  const scheduler = getSchedulerState();
  const key = batchGroupKey(group);
  if (scheduler.timers.has(key)) return;
  const timer = setTimeout(() => {
    scheduler.timers.delete(key);
    void flushBridgeBatchGroup(group).catch((err) => {
      console.error(
        `[bridge ${group.bridge_id}] batch flush failed for ${group.remote_jid}:`,
        errorMessage(err),
      );
    });
  }, Math.max(0, delay_ms));
  timer.unref?.();
  scheduler.timers.set(key, timer);
}

function scheduleBatchFlush(group: BridgeBatchGroupIdentity): void {
  scheduleBatchTimer(group, new Date(group.flush_at).getTime() - Date.now());
}

function scheduleBatchRetry(group: BridgeBatchGroupIdentity): void {
  const scheduler = getSchedulerState();
  const key = batchGroupKey(group);
  const attempts = (scheduler.retries.get(key) ?? 0) + 1;
  if (attempts > BATCH_MAX_RETRIES) {
    console.error(
      `[bridge ${group.bridge_id}] batch for ${group.remote_jid} is due but no adapter is running; ` +
      `gave up after ${BATCH_MAX_RETRIES} retries (rows kept for resume)`,
    );
    return;
  }
  scheduler.retries.set(key, attempts);
  scheduleBatchTimer(group, BATCH_RETRY_DELAY_MS);
}

/* ------------------------------------------------------------------ */
/* Enqueue                                                             */
/* ------------------------------------------------------------------ */

function resolveBatchModel(agent: { model_config_name: string | null }): BridgeBatchModel | null {
  const cfg = resolveRunnableModelConfig(agent.model_config_name);
  if (!cfg) return null;
  return { provider: cfg.provider, model_id: cfg.model_id, params: getModelParams(cfg) };
}

/**
 * Buffer one chat message under its route's fixed window. Returns false when
 * the message could not be buffered (missing agent, storage error); the
 * caller then runs the normal immediate turn so the message is not lost.
 */
function enqueueBridgeBatch(
  adapter: BridgeAdapter,
  route: BridgeRouteRow,
  msg: InboundMessage,
): boolean {
  try {
    const agent = getAgentConfig(route.agent_id);
    if (!agent) return false; // immediate path preserves the missing-agent log/drop
    const model = resolveBatchModel(agent);
    const batch_key = `${msg.sender_jid ?? msg.participant_jid ?? msg.remote_jid}\u0000${msg.role}`;
    const result = enqueueBridgeBatchMessage({
      bridge_id: adapter.bridge_id,
      remote_jid: msg.remote_jid,
      route_id: route.id,
      batch_key,
      role: msg.role,
      sender_jid: msg.sender_jid ?? null,
      sender_name: msg.sender_name ?? null,
      push_name: msg.push_name ?? null,
      chat_name: msg.chat_name ?? null,
      is_group: msg.is_group,
      participant_jid: msg.participant_jid ?? null,
      text: msg.text,
      attachments: msg.attachments ? JSON.stringify(msg.attachments) : null,
      message_id: msg.message_id ?? null,
      source_timestamp: msg.timestamp ?? null,
      window_ms: route.batch_window_ms,
      max_messages: BRIDGE_BATCH_MAX_MESSAGES,
      max_chars: bridgeBatchMaxChars(model),
    });
    scheduleBatchFlush({
      bridge_id: adapter.bridge_id,
      remote_jid: msg.remote_jid,
      batch_key,
      flush_at: result.flush_at,
    });
    return true;
  } catch (err) {
    console.error(
      `[bridge ${adapter.bridge_id}] batch enqueue failed for ${msg.remote_jid}; dispatching immediately:`,
      errorMessage(err),
    );
    return false;
  }
}

/* ------------------------------------------------------------------ */
/* Flush                                                               */
/* ------------------------------------------------------------------ */

function parseBatchAttachments(raw: string | null): ContentPart[] {
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((part): part is ContentPart =>
      !!part && typeof part === "object" && typeof (part as { type?: unknown }).type === "string");
  } catch {
    return [];
  }
}

function lastNonNullValue<K extends keyof BridgeBatchMessageRow>(
  rows: readonly BridgeBatchMessageRow[],
  key: K,
): NonNullable<BridgeBatchMessageRow[K]> | null {
  for (let i = rows.length - 1; i >= 0; i -= 1) {
    const value = rows[i][key];
    if (value !== null && value !== undefined) return value as NonNullable<BridgeBatchMessageRow[K]>;
  }
  return null;
}

/** Merge a claimed group's rows into one inbound message (ADR-0151). */
function mergeBridgeBatchMessages(rows: BridgeBatchMessageRow[]): InboundMessage {
  const first = rows[0];
  const attachments: ContentPart[] = [];
  for (const row of rows) attachments.push(...parseBatchAttachments(row.attachments));
  return {
    remote_jid: first.remote_jid,
    push_name: lastNonNullValue(rows, "push_name"),
    chat_name: lastNonNullValue(rows, "chat_name"),
    sender_jid: first.sender_jid,
    sender_name: first.sender_name,
    text: rows.map((row) => row.text).join("\n\n"),
    timestamp: lastNonNullValue(rows, "source_timestamp"),
    attachments: attachments.length > 0 ? attachments : undefined,
    message_id: lastNonNullValue(rows, "message_id"),
    is_group: first.is_group === 1,
    participant_jid: first.participant_jid,
    role: first.role as InboundMessage["role"],
  };
}

async function flushBridgeBatchGroup(group: BridgeBatchGroupIdentity): Promise<void> {
  const scheduler = getSchedulerState();
  const key = batchGroupKey(group);
  const rows = listBridgeBatchMessages(group);
  if (rows.length === 0) {
    scheduler.retries.delete(key);
    return; // claimed elsewhere (or already flushed)
  }
  const bridge = getBridge(group.bridge_id);
  if (!bridge || bridge.enabled !== 1) {
    deleteBridgeBatchGroup(group);
    scheduler.retries.delete(key);
    console.warn(
      `[bridge ${group.bridge_id}] dropped buffered batch for ${group.remote_jid}: bridge is missing or disabled`,
    );
    return;
  }
  const route = resolveRoute(group.bridge_id, group.remote_jid);
  if (!route) {
    deleteBridgeBatchGroup(group);
    scheduler.retries.delete(key);
    console.log(
      `[bridge ${group.bridge_id}] dropped buffered batch for ${group.remote_jid}: no route`,
    );
    return;
  }
  if (!getAgentConfig(route.agent_id)) {
    deleteBridgeBatchGroup(group);
    scheduler.retries.delete(key);
    console.warn(
      `[bridge ${group.bridge_id}] route points at missing agent ${route.agent_id}, ` +
      `dropping buffered batch for ${group.remote_jid}`,
    );
    return;
  }
  const adapter = scheduler.adapters.get(group.bridge_id);
  if (!adapter) {
    scheduleBatchRetry(group); // rows intact; resume re-schedules after a restart
    return;
  }
  // Claim before running: at-most-once, matching the prior in-memory behavior
  // and avoiding replays of side-effecting turns after a crash.
  if (deleteBridgeBatchGroup(group) === 0) {
    scheduler.retries.delete(key);
    return;
  }
  scheduler.retries.delete(key);
  await runInboundTurn(adapter, route, mergeBridgeBatchMessages(rows), { batched: true });
}

/**
 * Schedule every persisted group (optionally one bridge) at its `flush_at`;
 * overdue groups fire immediately. Prunes rows older than seven days first.
 */
export async function resumeBridgeBatches(bridge_id?: string): Promise<void> {
  pruneBridgeBatchMessages(new Date(Date.now() - BATCH_RETENTION_MS).toISOString());
  const scheduler = getSchedulerState();
  for (const group of listOpenBridgeBatchGroups(bridge_id)) {
    const identity: BridgeBatchGroupIdentity = {
      bridge_id: group.bridge_id,
      remote_jid: group.remote_jid,
      batch_key: group.batch_key,
      flush_at: group.flush_at,
    };
    scheduler.retries.delete(batchGroupKey(identity));
    scheduleBatchFlush(identity);
  }
}

/* ------------------------------------------------------------------ */
/* Turn                                                                */
/* ------------------------------------------------------------------ */

function resolveDispatchTarget(adapter: BridgeAdapter, route: BridgeRouteRow) {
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
 * Run one agent turn for an already-resolved route and reply through the
 * originating adapter. Opens the agent's one thread (ADR-0141;
 * `history_bridge_key` scopes history per channel).
 */
async function runInboundTurn(
  adapter: BridgeAdapter,
  route: BridgeRouteRow,
  msg: InboundMessage,
  options: { batched?: boolean } = {},
): Promise<void> {
  const target = resolveDispatchTarget(adapter, route);
  if (!target) return;
  const { agentId, thread } = target;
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
      // A flushed batch was already claimed (its rows are gone) and has waited
      // out its window; expiring it in the queue would discard every message.
      queue_expires_at: willReply || options.batched ? undefined : Date.now() + 5 * 60_000,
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
}

/**
 * Handle one inbound message: resolve the route once (unrouted → drop), buffer
 * it when the route batches chat lines, otherwise run the turn immediately.
 * Never throws — adapter callbacks must not tear down a platform socket.
 */
export async function handleInboundMessage(
  adapter: BridgeAdapter,
  msg: InboundMessage,
): Promise<void> {
  try {
    const route = resolveRoute(adapter.bridge_id, msg.remote_jid);
    if (!route) {
      console.log(`[bridge ${adapter.bridge_id}] dropped: no route for ${msg.remote_jid} (${msg.push_name ?? "?"})`);
      return;
    }
    if (route.batch_window_ms > 0 && !msg.event && enqueueBridgeBatch(adapter, route, msg)) {
      return;
    }
    await runInboundTurn(adapter, route, msg);
  } catch (err) {
    console.error(`[bridge ${adapter.bridge_id}] dispatcher error on ${msg.remote_jid}:`, errorMessage(err));
  }
}
