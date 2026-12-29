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
// Push services reject encrypted payloads above 4096 bytes with HTTP 413. The
// AES128GCM framing adds ~103 bytes, so budget the JSON below that ceiling.
// Field limits mirror readPushPayload in app/sw.ts: trimmed UTF-16 code-unit
// slices (title 160, body 600, tag 200, url 512, icon 512, agentId/threadId
// 200), plus the byte budget below.
const MAX_PUSH_PAYLOAD_BYTES = 3800;
const MAX_PUSH_ICON_LENGTH = 512;
const MAX_PUSH_TITLE_CHARS = 160;
const MAX_PUSH_BODY_CHARS = 600;
const MAX_PUSH_TAG_CHARS = 200;
const MAX_PUSH_URL_CHARS = 512;
const MAX_PUSH_ID_CHARS = 200;
const PUSH_ICON_BASE_URL = "https://jarela.invalid/";
const PUSH_ICON_ORIGIN = new URL(PUSH_ICON_BASE_URL).origin;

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

function clampUtf16(value: string, maxUnits: number): string {
  if (value.length <= maxUnits) return value;
  let end = maxUnits;
  const last = value.charCodeAt(end - 1);
  // Do not leave a lone high surrogate at the cut; the service worker's
  // boundedText would otherwise keep a replacement/partial glyph.
  if (last >= 0xd800 && last <= 0xdbff) end -= 1;
  return value.slice(0, end);
}

// Mirrors boundedText in app/sw.ts: trim, then clamp UTF-16 code units.
function clampPushText(value: string, maxUnits: number): string {
  return clampUtf16(value.trim(), maxUnits);
}

function utf8ByteLength(value: string): number {
  return new TextEncoder().encode(value).byteLength;
}

// Uploaded agent icons are stored as multi-megabyte data URLs. Embedding one in
// a push payload exceeds the push-service size limit (HTTP 413), so only
// same-origin paths (absolute or relative, normalized to `/…`) bounded to 512
// chars are forwarded; data URLs, external origins, and malformed values fall
// back to the default app icon.
function safePushIcon(icon: string | null | undefined): string {
  if (typeof icon !== "string") return DEFAULT_PUSH_ICON;
  const trimmed = icon.trim();
  if (!trimmed || trimmed.length > MAX_PUSH_ICON_LENGTH) return DEFAULT_PUSH_ICON;
  try {
    const parsed = new URL(trimmed, PUSH_ICON_BASE_URL);
    if (parsed.origin !== PUSH_ICON_ORIGIN) return DEFAULT_PUSH_ICON;
    const path = `${parsed.pathname}${parsed.search}`;
    return path.length <= MAX_PUSH_ICON_LENGTH ? path : DEFAULT_PUSH_ICON;
  } catch {
    return DEFAULT_PUSH_ICON;
  }
}

interface PushPayloadFields {
  title: string;
  body: string;
  tag: string;
  icon: string;
  url: string;
  agentId: string | null;
  threadId: string | null;
}

function fitBody(fields: PushPayloadFields): string | null {
  // Multi-byte text can still exceed the budget after character clamping;
  // binary-search the longest body prefix that fits.
  const bodyChars = Array.from(fields.body);
  let low = 0;
  let high = bodyChars.length;
  let best: string | null = null;
  while (low <= high) {
    const mid = Math.floor((low + high) / 2);
    const candidate = JSON.stringify({ ...fields, body: bodyChars.slice(0, mid).join("") });
    if (utf8ByteLength(candidate) <= MAX_PUSH_PAYLOAD_BYTES) {
      best = candidate;
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }
  return best;
}

function serializeWithIcon(fields: PushPayloadFields): string | null {
  const direct = JSON.stringify(fields);
  if (utf8ByteLength(direct) <= MAX_PUSH_PAYLOAD_BYTES) return direct;
  return fitBody(fields);
}

function serializePushPayload(fields: PushPayloadFields): string | null {
  const clamped: PushPayloadFields = {
    ...fields,
    title: clampPushText(fields.title, MAX_PUSH_TITLE_CHARS),
    body: clampPushText(fields.body, MAX_PUSH_BODY_CHARS),
    tag: clampPushText(fields.tag, MAX_PUSH_TAG_CHARS),
    url: clampUtf16(fields.url, MAX_PUSH_URL_CHARS),
    agentId: fields.agentId === null ? null : clampPushText(fields.agentId, MAX_PUSH_ID_CHARS),
    threadId: fields.threadId === null ? null : clampPushText(fields.threadId, MAX_PUSH_ID_CHARS),
  };
  // Keep the agent icon while shortening the body; only fall back to the
  // default icon when no body prefix fits with the original icon.
  const fitted = serializeWithIcon(clamped);
  if (fitted) return fitted;
  if (clamped.icon !== DEFAULT_PUSH_ICON) {
    return serializeWithIcon({ ...clamped, icon: DEFAULT_PUSH_ICON });
  }
  return null;
}

function buildPushPayload(event: PushableEvent): string | null {
  const agentId = event.agent_id ?? null;
  const agent = safeGetAgentConfig(agentId);
  const formatted = formatNotificationEvent(event, (id) => {
    if (id && id !== agentId) return safeGetAgentConfig(id)?.name ?? getAppName();
    return agent?.name ?? getAppName();
  });
  if (!formatted) return null;
  // Top-level fields match the service worker's readPushPayload contract in
  // app/sw.ts; serializePushPayload applies the same clamps as that reader.
  return serializePushPayload({
    title: formatted.title,
    body: formatted.body,
    tag: formatted.tag,
    icon: safePushIcon(agent?.icon),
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
    if (!payload) {
      console.warn(`[push] payload exceeds ${MAX_PUSH_PAYLOAD_BYTES}-byte budget; delivery skipped`);
      return { sent: 0, removed: 0, failed: subscriptions.length };
    }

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
