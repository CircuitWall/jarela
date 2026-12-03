import { encrypt, decryptIfNeeded } from "@/lib/crypto/envelope";
import { withDbTransaction } from "@/lib/db/transaction";
import { readSettingValue } from "./app-settings-json";
import { queryOne, runSql } from "./sql";
import {
  AdvertisementPolicySchema, AdvertisementStateSchema, defaultAdvertisementPolicy,
  type AdvertisementPolicy, type AdvertisementState,
} from "@/lib/agents/advertisement-contract";

const NS = "agent-advertisements";
const POLICY = "agent-advertisement-policy";
const UPSERT_SQL = "INSERT INTO memory_store(namespace,key,value,created_at,updated_at) VALUES(?,?,?,?,?) ON CONFLICT(namespace,key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at";
export function getAdvertisementPolicy(): AdvertisementPolicy {
  const value = readSettingValue(POLICY);
  return value !== null ? AdvertisementPolicySchema.parse(JSON.parse(value)) : defaultAdvertisementPolicy();
}
export function setAdvertisementPolicy(policy: AdvertisementPolicy): void {
  const checked = AdvertisementPolicySchema.parse(policy);
  const timestamp = new Date().toISOString();
  runSql(UPSERT_SQL, "app-settings", POLICY, JSON.stringify(checked), timestamp, timestamp);
}
export function getAdvertisement(agentId: string): AdvertisementState | null {
  const row = queryOne<{ value: string }>("SELECT value FROM memory_store WHERE namespace=? AND key=?", NS, agentId);
  return row ? AdvertisementStateSchema.parse(JSON.parse(decryptIfNeeded(row.value))) : null;
}
export function putAdvertisement(state: AdvertisementState): void {
  const checked = AdvertisementStateSchema.parse(state);
  runSql(UPSERT_SQL, NS, state.agent_id, encrypt(JSON.stringify(checked)), state.updated_at, state.updated_at);
}
export function deleteAdvertisement(agentId: string): void {
  runSql("DELETE FROM memory_store WHERE namespace=? AND key=?", NS, agentId);
}
export function invalidateAdvertisement(agentId: string): void {
  const prior = getAdvertisement(agentId);
  if (prior) putAdvertisement({
    ...prior, status: prior.enabled ? "stale" : "disabled", advertisement: null,
    attempts: 0, next_retry_at: null, updated_at: new Date().toISOString(),
  });
}
export function notifyAdvertisementSourceChanged(agentId: string): void {
  try {
    invalidateAdvertisement(agentId);
  } catch {
    console.warn("[advertisements] config saved but metadata invalidation failed");
  }
}
/**
 * Rolling-hour call budget, per agent. A shared ledger let one agent's
 * generation consume the budget that another agent needed after a roster-wide
 * source change, so each agent now has its own key.
 */
export function reserveAdvertisementCall(agentId: string, timestamp: number, limit: number): boolean {
  return withDbTransaction(() => {
    const key = `agent-advertisement-usage:${agentId}`;
    const value = readSettingValue(key);
    const prior: unknown = value !== null ? JSON.parse(value) : [];
    if (!Array.isArray(prior) || !prior.every((item) => typeof item === "number" && Number.isFinite(item))) {
      throw new Error("Invalid stored advertisement usage ledger");
    }
    const calls = prior.filter((item: number) => item > timestamp - 3600000);
    if (calls.length >= limit) return false;
    calls.push(timestamp);
    const now = new Date(timestamp).toISOString();
    runSql(UPSERT_SQL, "app-settings", key, JSON.stringify(calls), now, now);
    return true;
  });
}
