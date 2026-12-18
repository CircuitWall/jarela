import { decryptIfNeeded, encrypt } from "@/lib/crypto/envelope";
import { getDb } from "@/lib/db";
import { readSettingValue } from "./app-settings-json";
import { runSql } from "./sql";

// VAPID keypair for Web Push (ADR-0154). Stored as one envelope-encrypted JSON
// document in the app-settings namespace. The private key never leaves the
// server and neither key is ever logged.

const SETTINGS_NAMESPACE = "app-settings";
const VAPID_SETTING_KEY = "push_vapid_keys";
const MAX_VAPID_KEY_LENGTH = 512;
const UPSERT_SQL = `INSERT INTO memory_store (namespace, key, value, created_at, updated_at, embedding)
VALUES (?, ?, ?, ?, ?, NULL)
ON CONFLICT(namespace, key) DO UPDATE SET
  value = excluded.value,
  updated_at = excluded.updated_at,
  embedding = NULL`;

export interface PushVapidKeys {
  public_key: string;
  private_key: string;
}

function isValidKey(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0 && value.length <= MAX_VAPID_KEY_LENGTH;
}

function validateKey(value: unknown, field: "public_key" | "private_key"): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new Error(`VAPID ${field} must be a non-empty string`);
  }
  if (value.length > MAX_VAPID_KEY_LENGTH) {
    throw new Error(`VAPID ${field} exceeds ${MAX_VAPID_KEY_LENGTH} characters`);
  }
  return value;
}

function validateKeys(keys: PushVapidKeys): PushVapidKeys {
  if (!keys || typeof keys !== "object" || Array.isArray(keys)) {
    throw new Error("VAPID keys are required");
  }
  const candidate = keys as { public_key?: unknown; private_key?: unknown };
  return {
    public_key: validateKey(candidate.public_key, "public_key"),
    private_key: validateKey(candidate.private_key, "private_key"),
  };
}

export function getPushVapidKeys(): PushVapidKeys | null {
  const stored = readSettingValue(VAPID_SETTING_KEY);
  if (stored === null) return null;
  try {
    const parsed: unknown = JSON.parse(decryptIfNeeded(stored));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const candidate = parsed as { public_key?: unknown; private_key?: unknown };
    if (!isValidKey(candidate.public_key) || !isValidKey(candidate.private_key)) return null;
    return {
      public_key: candidate.public_key,
      private_key: candidate.private_key,
    };
  } catch {
    return null;
  }
}

export function savePushVapidKeys(keys: PushVapidKeys): void {
  const validated = validateKeys(keys);
  // Initialise the database (and at-rest master key) before encrypting.
  getDb();
  const stored = encrypt(JSON.stringify(validated));
  const timestamp = new Date().toISOString();
  runSql(UPSERT_SQL, SETTINGS_NAMESPACE, VAPID_SETTING_KEY, stored, timestamp, timestamp);
}
