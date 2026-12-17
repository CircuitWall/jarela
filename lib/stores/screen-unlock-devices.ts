import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import { withDbTransaction } from "@/lib/db/transaction";
import { readJsonSetting, writeJsonSetting } from "./app-settings-json";

/**
 * Phones enrolled for Face ID unlock of the idle screen lock (ADR-0155).
 * One versioned JSON envelope `{ v: 1, devices: [...] }` in the `security.devices`
 * setting; no schema change. A value written by a newer Jarela (`v` > 1) reads as
 * empty and refuses every write, so an older build cannot destroy newer data.
 * Only sha256(secret) is stored. The secret clears the idle screen lock only:
 * it is not the PIN and cannot unwrap the master key.
 * `verifyDeviceSecret` updates `last_used_at`, so a successful verify is a write.
 * Retention: the caller passes `maxDevices`; records are removed by revoke, by PIN
 * change, or when unused for the caller's TTL (`pruneExpiredDevices`).
 */
const KEY = "security.devices";

export interface ScreenUnlockDeviceRecord {
  id: string;
  label: string;
  secret_sha256: string;
  identity: string | null;
  created_at: string;
  last_used_at: string | null;
}

export interface ScreenUnlockDevice {
  id: string;
  label: string;
  identity: string | null;
  created_at: string;
  last_used_at: string | null;
}

export type EnrolDeviceResult = { ok: true; id: string } | { ok: false; reason: "device-limit" };

function sha256(text: string): Buffer {
  return createHash("sha256").update(text, "utf8").digest();
}

function isRecord(value: unknown): value is ScreenUnlockDeviceRecord {
  if (!value || typeof value !== "object") return false;
  const r = value as Record<string, unknown>;
  return (
    typeof r.id === "string" &&
    typeof r.label === "string" &&
    typeof r.secret_sha256 === "string" &&
    /^[0-9a-f]{64}$/.test(r.secret_sha256) &&
    (r.identity === null || typeof r.identity === "string") &&
    typeof r.created_at === "string" &&
    (r.last_used_at === null || typeof r.last_used_at === "string")
  );
}

const SCHEMA_VERSION = 1;

function isEnvelope(value: unknown): value is { v: number; devices?: unknown } {
  return !!value && typeof value === "object" && !Array.isArray(value) && typeof (value as { v?: unknown }).v === "number";
}

function isFromNewerVersion(stored: unknown): boolean {
  return isEnvelope(stored) && stored.v > SCHEMA_VERSION;
}

function readRecords(): ScreenUnlockDeviceRecord[] {
  const stored = readJsonSetting<unknown>(KEY);
  if (!isEnvelope(stored) || stored.v !== SCHEMA_VERSION || !Array.isArray(stored.devices)) return [];
  return stored.devices.filter(isRecord);
}

/** Throws before anything changes when the stored value belongs to a newer Jarela. */
function readRecordsForWrite(): ScreenUnlockDeviceRecord[] {
  if (isFromNewerVersion(readJsonSetting<unknown>(KEY))) {
    throw new Error("security.devices was written by a newer version of Jarela");
  }
  return readRecords();
}

function writeRecords(devices: ScreenUnlockDeviceRecord[]): void {
  writeJsonSetting(KEY, { v: SCHEMA_VERSION, devices });
}

function toDevice(record: ScreenUnlockDeviceRecord): ScreenUnlockDevice {
  return {
    id: record.id,
    label: record.label,
    identity: record.identity,
    created_at: record.created_at,
    last_used_at: record.last_used_at,
  };
}

export function enrolDevice(input: {
  label: string;
  secret: string;
  identity: string | null;
  maxDevices: number;
}): EnrolDeviceResult {
  return withDbTransaction(() => {
    const records = readRecordsForWrite();
    if (records.length >= input.maxDevices) {
      return { ok: false, reason: "device-limit" } as const;
    }
    const id = randomUUID();
    records.push({
      id,
      label: input.label,
      secret_sha256: sha256(input.secret).toString("hex"),
      identity: input.identity,
      created_at: new Date().toISOString(),
      last_used_at: null,
    });
    writeRecords(records);
    return { ok: true, id } as const;
  });
}

export function verifyDeviceSecret(id: string, secret: string, identity: string | null): boolean {
  return withDbTransaction(() => {
    const records = readRecords();
    const record = records.find((r) => r.id === id);
    if (!record) return false;
    const secretOk = timingSafeEqual(sha256(secret), Buffer.from(record.secret_sha256, "hex"));
    if (!secretOk || record.identity !== identity) return false;
    record.last_used_at = new Date().toISOString();
    writeRecords(records);
    return true;
  });
}

export function listDevices(): ScreenUnlockDevice[] {
  return readRecords().map(toDevice);
}

export function revokeDevice(id: string): boolean {
  return withDbTransaction(() => {
    const records = readRecordsForWrite();
    const remaining = records.filter((r) => r.id !== id);
    if (remaining.length === records.length) return false;
    writeRecords(remaining);
    return true;
  });
}

export function pruneExpiredDevices(maxAgeMs: number, now: number = Date.now()): number {
  // A NaN or negative TTL is a caller bug; refuse to read it as "everything is expired"
  // and silently wipe every enrolled device.
  if (!(maxAgeMs >= 0)) return 0;
  return withDbTransaction(() => {
    const records = readRecordsForWrite();
    const live = records.filter((r) => {
      const lastActivity = Date.parse(r.last_used_at ?? r.created_at);
      return !Number.isNaN(lastActivity) && now - lastActivity <= maxAgeMs;
    });
    const removed = records.length - live.length;
    if (removed > 0) writeRecords(live);
    return removed;
  });
}

export function revokeAllDevices(): number {
  return withDbTransaction(() => {
    const count = readRecordsForWrite().length;
    if (count > 0) writeRecords([]);
    return count;
  });
}
