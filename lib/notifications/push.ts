import { generateVAPIDKeys, sendNotification } from "web-push";
import { formatNotificationEvent, isNotifiableEvent } from "@/api/notification-format";
import { isQuietHours } from "@/api/notification-settings";
import { getAppName } from "@/lib/env/app-config";
import { subscribe, type AppEvent, type NotificationEvent } from "./bus";
import { getAgentConfig, type AgentConfigRow } from "@/lib/stores/agent-configs";
import { getNotificationSettings } from "@/lib/stores/app-settings";
import {
  deletePushSubscription,
  listPushSubscriptions,
  markPushSubscriptionDelivered,
  markPushSubscriptionFailed,
  type StoredPushSubscription,
} from "@/lib/stores/push-subscriptions";
import { getPushVapidKeys, savePushVapidKeys, type PushVapidKeys } from "@/lib/stores/push-vapid";
import { getOrCreateGlobal } from "@/lib/utils/global-state";

// Web Push delivery for ADR-0154. VAPID keys are generated on first use and
// persisted encrypted through the push-vapid store; subscriptions are read
// through the push-subscriptions store. Nothing here logs endpoints, key
// material, or notification bodies — only bounded status/id/provider tokens.

const VAPID_SUBJECT = "https://github.com/CircuitWall/jarela";
const DEFAULT_PUSH_ICON = "/icon-192.png";
const PUSH_TTL_SECONDS = 3600;
const MAX_PUSH_CONCURRENCY = 4;
const MAX_LOG_TOKEN_LENGTH = 64;
const PUSH_PROVIDER = "web-push";
const PUSH_LISTENER_GLOBAL_KEY = "__jarela_push_notifications";

export interface PushDeliverySummary {
  sent: number;
  removed: number;
  failed: number;
  skipped?: boolean;
}

type PushableEvent = Extract<
  NotificationEvent,
  { type: "run_completed" | "task_completed" | "bridge_message_received" }
>;

interface PushListenerState {
  stop: (() => void) | null;
}

function skippedSummary(): PushDeliverySummary {
  return { sent: 0, removed: 0, failed: 0, skipped: true };
}

function boundedToken(value: unknown, fallback = "unknown"): string {
  const text = typeof value === "string" ? value.trim() : "";
  if (!text) return fallback;
  return text.slice(0, MAX_LOG_TOKEN_LENGTH);
}

function statusCodeOf(error: unknown): number | null {
  if (!error || typeof error !== "object") return null;
  const candidate = (error as { statusCode?: unknown }).statusCode;
  return typeof candidate === "number" && Number.isFinite(candidate) ? candidate : null;
}

function errorNameOf(error: unknown): string {
  if (error instanceof Error) return boundedToken(error.name, "Error");
  if (error && typeof error === "object") {
    const candidate = (error as { name?: unknown }).name;
    if (typeof candidate === "string") return boundedToken(candidate, "Error");
  }
  return "Error";
}

function isPushableEvent(event: NotificationEvent): event is PushableEvent {
  return (
    event.type === "run_completed" ||
    event.type === "task_completed" ||
    event.type === "bridge_message_received"
  );
}

// Quiet hours are an app-wide contact preference (ADR-0155 section 4), applied
// uniformly to every pushable event. A settings read failure fails open so a
// storage error never silently drops notifications.
function quietHoursActive(now: Date = new Date()): boolean {
  try {
    return isQuietHours(getNotificationSettings().quiet_hours, now);
  } catch (error) {
    console.warn(
      `[push] notification settings unavailable; quiet hours ignored error=${errorNameOf(error)}`,
    );
    return false;
  }
}

function ensureVapidKeys(): PushVapidKeys {
  const stored = getPushVapidKeys();
  if (stored) return stored;
  const { publicKey, privateKey } = generateVAPIDKeys();
  const keys: PushVapidKeys = { public_key: publicKey, private_key: privateKey };
  savePushVapidKeys(keys);
  return keys;
}

export function getPushPublicKey(): string {
  return ensureVapidKeys().public_key;
}

function loadVapidKeysForSend(): PushVapidKeys | null {
  let keys = getPushVapidKeys();
  if (!keys) {
    getPushPublicKey();
    keys = getPushVapidKeys();
  }
  return keys;
}

function safeGetAgentConfig(id: string | null): AgentConfigRow | null {
  if (!id) return null;
  try {
    return getAgentConfig(id);
  } catch {
    return null;
  }
}

function buildPushPayload(event: PushableEvent): string | null {
  const agentId = event.agent_id ?? null;
  const agent = safeGetAgentConfig(agentId);
  const formatted = formatNotificationEvent(event, (id) => {
    if (id && id !== agentId) return safeGetAgentConfig(id)?.name ?? getAppName();
    return agent?.name ?? getAppName();
  });
  if (!formatted) return null;
  const icon = agent?.icon?.trim() || DEFAULT_PUSH_ICON;
  // Top-level fields match the service worker's readPushPayload contract in app/sw.ts.
  return JSON.stringify({
    title: formatted.title,
    body: formatted.body,
    tag: formatted.tag,
    icon,
    url: formatted.url,
    agentId: formatted.agentId,
    threadId: formatted.threadId,
  });
}

async function sendToSubscription(
  subscription: StoredPushSubscription,
  payload: string,
  keys: PushVapidKeys,
  summary: PushDeliverySummary,
): Promise<void> {
  try {
    await sendNotification(
      { endpoint: subscription.endpoint, keys: subscription.keys },
      payload,
      {
        vapidDetails: {
          subject: VAPID_SUBJECT,
          publicKey: keys.public_key,
          privateKey: keys.private_key,
        },
        TTL: PUSH_TTL_SECONDS,
        urgency: "normal",
      },
    );
  } catch (error) {
    const statusCode = statusCodeOf(error);
    if (statusCode === 404 || statusCode === 410) {
      try {
        deletePushSubscription(subscription.id);
      } catch (deleteError) {
        console.warn(
          `[push] subscription removal failed id=${boundedToken(subscription.id)} status=${statusCode} error=${errorNameOf(deleteError)}`,
        );
      }
      summary.removed += 1;
    } else {
      try {
        markPushSubscriptionFailed(subscription.id);
      } catch (markError) {
        console.warn(
          `[push] subscription failure record failed id=${boundedToken(subscription.id)} status=${statusCode ?? "unknown"} error=${errorNameOf(markError)}`,
        );
      }
      summary.failed += 1;
    }
    console.warn(
      `[push] delivery failed id=${boundedToken(subscription.id)} status=${statusCode ?? "unknown"} provider=${PUSH_PROVIDER}`,
    );
    return;
  }

  try {
    markPushSubscriptionDelivered(subscription.id);
  } catch (markError) {
    console.warn(
      `[push] subscription delivery record failed id=${boundedToken(subscription.id)} error=${errorNameOf(markError)}`,
    );
  }
  summary.sent += 1;
}

async function runBounded<T>(
  items: readonly T[],
  limit: number,
  worker: (item: T) => Promise<void>,
): Promise<void> {
  let next = 0;
  const workerCount = Math.min(limit, items.length);
  const runners = Array.from({ length: workerCount }, async () => {
    while (next < items.length) {
      const index = next;
      next += 1;
      await worker(items[index]);
    }
  });
  await Promise.all(runners);
}

export async function pushEventToSubscribers(event: NotificationEvent): Promise<PushDeliverySummary> {
  const summary: PushDeliverySummary = { sent: 0, removed: 0, failed: 0 };
  try {
    if (!isPushableEvent(event) || !isNotifiableEvent(event)) return skippedSummary();
    if (quietHoursActive()) return skippedSummary();
    const subscriptions = listPushSubscriptions();
    if (subscriptions.length === 0) return skippedSummary();

    const payload = buildPushPayload(event);
    if (!payload) return skippedSummary();

    let loadedKeys = loadVapidKeysForSend();
    if (!loadedKeys) {
      console.warn("[push] VAPID keys unavailable; delivery skipped");
      return skippedSummary();
    }
    const vapidKeys: PushVapidKeys = loadedKeys;

    await runBounded(subscriptions, MAX_PUSH_CONCURRENCY, (subscription) =>
      sendToSubscription(subscription, payload, vapidKeys, summary),
    );
    return summary;
  } catch (error) {
    console.warn(
      `[push] delivery aborted status=${statusCodeOf(error) ?? "unknown"} error=${errorNameOf(error)}`,
    );
    return { ...summary, skipped: true };
  }
}

function pushListenerState(): PushListenerState {
  return getOrCreateGlobal<PushListenerState>(PUSH_LISTENER_GLOBAL_KEY, () => ({ stop: null }));
}

export function startPushNotifications(): () => void {
  const state = pushListenerState();
  if (state.stop) return state.stop;

  let active = true;
  let unsubscribe: (() => void) | null = null;

  const listener = (event: AppEvent): void => {
    if (!active || event.type === "activity_update") return;
    if (!isPushableEvent(event) || !isNotifiableEvent(event)) return;
    void pushEventToSubscribers(event).catch((error: unknown) => {
      console.warn(`[push] listener delivery error=${errorNameOf(error)}`);
    });
  };

  const cleanup = (): void => {
    if (!active) return;
    active = false;
    if (state.stop === cleanup) state.stop = null;
    const off = unsubscribe;
    unsubscribe = null;
    try {
      off?.();
    } catch {
      /* unsubscribe is a Set delete; ignore defensive failure */
    }
  };

  state.stop = cleanup;
  try {
    unsubscribe = subscribe(listener);
  } catch (error) {
    active = false;
    if (state.stop === cleanup) state.stop = null;
    throw error;
  }
  return cleanup;
}
