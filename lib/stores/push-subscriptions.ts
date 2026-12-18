import { createHash } from "node:crypto";
import { decryptIfNeeded, encrypt } from "@/lib/crypto/envelope";
import { withDbTransaction } from "@/lib/db/transaction";
import { queryAll, queryOne, runSql } from "./sql";

// Web Push subscriptions (ADR-0154). endpoint, p256dh, and auth are capability
// secrets and are envelope-encrypted at rest. The primary key is the SHA-256
// hash of the endpoint so re-registering a browser is an idempotent upsert.
// Retention: at most MAX_PUSH_SUBSCRIPTIONS rows are kept; oldest rows by
// created_at (then id) are pruned in the same transaction as each save.

export const MAX_PUSH_SUBSCRIPTIONS = 20;
const MAX_ENDPOINT_LENGTH = 4096;
const MAX_KEY_LENGTH = 512;
const MAX_USER_AGENT_LENGTH = 300;
const ROW_COLUMNS =
  "id, endpoint, p256dh, auth, user_agent, created_at, updated_at, last_success_at, failure_count";

export interface PushSubscriptionKeys {
  p256dh: string;
  auth: string;
}

export interface SavePushSubscriptionInput {
  endpoint: string;
  keys: PushSubscriptionKeys;
  user_agent?: string | null;
}

export interface SavePushSubscriptionResult {
  id: string;
  created: boolean;
}

export interface StoredPushSubscription {
  id: string;
  endpoint: string;
  keys: PushSubscriptionKeys;
  user_agent: string | null;
  created_at: string;
  updated_at: string;
  last_success_at: string | null;
  failure_count: number;
}

export interface PushSubscriptionRow {
  id: string;
  endpoint: string;
  p256dh: string;
  auth: string;
  user_agent: string | null;
  created_at: string;
  updated_at: string;
  last_success_at: string | null;
  failure_count: number;
}

const now = (): string => new Date().toISOString();

function validateEndpoint(value: unknown): string {
  if (typeof value !== "string") throw new Error("Push subscription endpoint must be a string");
  const endpoint = value.trim();
  if (!endpoint) throw new Error("Push subscription endpoint must be a non-empty URL");
  if (endpoint.length > MAX_ENDPOINT_LENGTH) {
    throw new Error(`Push subscription endpoint exceeds ${MAX_ENDPOINT_LENGTH} characters`);
  }
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    throw new Error("Push subscription endpoint must be a valid URL");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error("Push subscription endpoint must use http or https");
  }
  return endpoint;
}

function validateKey(value: unknown, field: "p256dh" | "auth"): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new Error(`Push subscription ${field} key must be a non-empty string`);
  }
  if (value.length > MAX_KEY_LENGTH) {
    throw new Error(`Push subscription ${field} key exceeds ${MAX_KEY_LENGTH} characters`);
  }
  return value;
}

function normalizeUserAgent(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string") throw new Error("Push subscription user_agent must be a string");
  const trimmed = value.trim();
  if (trimmed.length === 0) return null;
  if (trimmed.length > MAX_USER_AGENT_LENGTH) {
    throw new Error(`Push subscription user_agent exceeds ${MAX_USER_AGENT_LENGTH} characters`);
  }
  return trimmed;
}

function parseSavePushSubscriptionInput(input: SavePushSubscriptionInput): {
  endpoint: string;
  keys: PushSubscriptionKeys;
  user_agent: string | null;
} {
  if (!input || typeof input !== "object") throw new Error("Push subscription input is required");
  const candidate = input as { endpoint?: unknown; keys?: unknown; user_agent?: unknown };
  const endpoint = validateEndpoint(candidate.endpoint);
  if (!candidate.keys || typeof candidate.keys !== "object" || Array.isArray(candidate.keys)) {
    throw new Error("Push subscription keys are required");
  }
  const rawKeys = candidate.keys as Record<string, unknown>;
  const keys: PushSubscriptionKeys = {
    p256dh: validateKey(rawKeys.p256dh, "p256dh"),
    auth: validateKey(rawKeys.auth, "auth"),
  };
  return { endpoint, keys, user_agent: normalizeUserAgent(candidate.user_agent) };
}

function subscriptionIdForEndpoint(endpoint: string): string {
  return createHash("sha256").update(endpoint, "utf8").digest("hex");
}

function toStoredPushSubscription(row: PushSubscriptionRow): StoredPushSubscription {
  return {
    id: row.id,
    endpoint: decryptIfNeeded(row.endpoint),
    keys: {
      p256dh: decryptIfNeeded(row.p256dh),
      auth: decryptIfNeeded(row.auth),
    },
    user_agent: row.user_agent,
    created_at: row.created_at,
    updated_at: row.updated_at,
    last_success_at: row.last_success_at,
    failure_count: row.failure_count,
  };
}

export function savePushSubscription(input: SavePushSubscriptionInput): SavePushSubscriptionResult {
  const { endpoint, keys, user_agent } = parseSavePushSubscriptionInput(input);
  const id = subscriptionIdForEndpoint(endpoint);
  return withDbTransaction(() => {
    const timestamp = now();
    const encryptedEndpoint = encrypt(endpoint);
    const encryptedP256dh = encrypt(keys.p256dh);
    const encryptedAuth = encrypt(keys.auth);
    const existing = queryOne<{ created_at: string }>(
      "SELECT created_at FROM push_subscriptions WHERE id = ?",
      id,
    );
    if (existing) {
      runSql(
        `UPDATE push_subscriptions
         SET endpoint = ?, p256dh = ?, auth = ?, user_agent = ?, updated_at = ?, failure_count = 0
         WHERE id = ?`,
        encryptedEndpoint, encryptedP256dh, encryptedAuth, user_agent, timestamp, id,
      );
    } else {
      runSql(
        `INSERT INTO push_subscriptions
         (id, endpoint, p256dh, auth, user_agent, created_at, updated_at, last_success_at, failure_count)
         VALUES (?, ?, ?, ?, ?, ?, ?, NULL, 0)`,
        id, encryptedEndpoint, encryptedP256dh, encryptedAuth, user_agent, timestamp, timestamp,
      );
    }
    // Keep the newest MAX_PUSH_SUBSCRIPTIONS rows; ties on created_at keep the
    // lexicographically larger id and prune the smaller one.
    runSql(
      `DELETE FROM push_subscriptions
       WHERE id NOT IN (
         SELECT id FROM push_subscriptions
         ORDER BY created_at DESC, id DESC
         LIMIT ?
       )`,
      MAX_PUSH_SUBSCRIPTIONS,
    );
    return { id, created: !existing };
  });
}

export function listPushSubscriptions(): StoredPushSubscription[] {
  return queryAll<PushSubscriptionRow>(
    `SELECT ${ROW_COLUMNS} FROM push_subscriptions ORDER BY created_at ASC, id ASC`,
  ).map(toStoredPushSubscription);
}

export function deletePushSubscription(id: string): boolean {
  if (typeof id !== "string" || id.length === 0) return false;
  return runSql("DELETE FROM push_subscriptions WHERE id = ?", id) > 0;
}

export function deletePushSubscriptionByEndpoint(endpoint: string): boolean {
  let normalized: string;
  try {
    normalized = validateEndpoint(endpoint);
  } catch {
    return false;
  }
  return deletePushSubscription(subscriptionIdForEndpoint(normalized));
}

export function markPushSubscriptionDelivered(id: string): void {
  if (typeof id !== "string" || id.length === 0) return;
  const timestamp = now();
  runSql(
    "UPDATE push_subscriptions SET last_success_at = ?, updated_at = ?, failure_count = 0 WHERE id = ?",
    timestamp, timestamp, id,
  );
}

export function markPushSubscriptionFailed(id: string): void {
  if (typeof id !== "string" || id.length === 0) return;
  runSql(
    "UPDATE push_subscriptions SET failure_count = failure_count + 1, updated_at = ? WHERE id = ?",
    now(), id,
  );
}

export function pushSubscriptionCount(): number {
  const row = queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM push_subscriptions");
  return Number(row?.count ?? 0);
}
