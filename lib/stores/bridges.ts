import { randomUUID } from "node:crypto";
import { withDbTransaction } from "@/lib/db/transaction";
import { deleteBridgeBatchesForBridge, deleteBridgeBatchesForRoute } from "./bridge-batches";
import { queryAll, queryOne, runSql } from "./sql";

export type BridgeKind = string;
export type BridgeStatus = "disconnected" | "pairing" | "connected" | "error";

export interface BridgeRow {
  id: string;
  kind: BridgeKind;
  name: string;
  status: BridgeStatus;
  qr: string | null;
  last_error: string | null;
  paired_id: string | null;
  enabled: number;          // 0 | 1
  forward_group_profile_updates: number;      // 0 | 1
  forward_group_participants_updates: number; // 0 | 1
  created_at: string;
  updated_at: string;
}

export interface BridgeRouteRow {
  id: string;
  bridge_id: string;
  remote_jid: string; // Specific JID, '*' catch-all, or comma-separated filter group
  agent_id: string;
  label: string | null;
  silent_mode: number;
  respond_to: "user" | "counterpart" | "device";
  batch_window_ms: number;
  last_seen_ts: number | null;
  created_at: string;
  updated_at: string;
}

export interface BridgeIgnoreRow {
  id: string;
  bridge_id: string;
  remote_jid: string;
  label: string | null;
  created_at: string;
}

const now = () => new Date().toISOString();

export function listBridges(): BridgeRow[] {
  return queryAll<BridgeRow>("SELECT * FROM bridges ORDER BY created_at ASC");
}

export function getBridge(id: string): BridgeRow | null {
  return queryOne<BridgeRow>("SELECT * FROM bridges WHERE id=?", id);
}

export function createBridge(input: { kind: BridgeKind; name: string }): BridgeRow {
  const id = randomUUID();
  const t = now();
  runSql(
    `INSERT INTO bridges (id, kind, name, status, qr, last_error, paired_id, enabled, forward_group_profile_updates, forward_group_participants_updates, created_at, updated_at)
     VALUES (?, ?, ?, 'disconnected', NULL, NULL, NULL, 0, 1, 1, ?, ?)`,
    id, input.kind, input.name, t, t,
  );
  return {
    id, kind: input.kind, name: input.name, status: "disconnected", qr: null, last_error: null, paired_id: null,
    enabled: 0, forward_group_profile_updates: 1, forward_group_participants_updates: 1, created_at: t, updated_at: t,
  };
}

export function updateBridge(
  id: string,
  patch: Partial<Pick<BridgeRow, "name" | "enabled" | "status" | "qr" | "last_error" | "paired_id" | "forward_group_profile_updates" | "forward_group_participants_updates">>,
): BridgeRow | null {
  const existing = getBridge(id);
  if (!existing) return null;
  const patched = <K extends keyof typeof patch>(key: K) => (patch[key] !== undefined ? patch[key] : existing[key]) as BridgeRow[K];
  const merged: BridgeRow = {
    ...existing,
    name: patch.name ?? existing.name,
    enabled: patch.enabled ?? existing.enabled,
    status: patch.status ?? existing.status,
    qr: patched("qr"),
    last_error: patched("last_error"),
    paired_id: patched("paired_id"),
    forward_group_profile_updates: patched("forward_group_profile_updates"),
    forward_group_participants_updates: patched("forward_group_participants_updates"),
    updated_at: now(),
  };
  runSql(
    `UPDATE bridges
     SET name=?, enabled=?, status=?, qr=?, last_error=?, paired_id=?, forward_group_profile_updates=?, forward_group_participants_updates=?, updated_at=?
     WHERE id=?`,
    merged.name, merged.enabled, merged.status, merged.qr, merged.last_error, merged.paired_id,
    merged.forward_group_profile_updates, merged.forward_group_participants_updates, merged.updated_at, id,
  );
  return merged;
}

export function deleteBridge(id: string): boolean {
  return withDbTransaction(() => {
    deleteBridgeBatchesForBridge(id);
    runSql("DELETE FROM bridge_routes WHERE bridge_id=?", id);
    runSql("DELETE FROM bridge_ignores WHERE bridge_id=?", id);
    return runSql("DELETE FROM bridges WHERE id=?", id) > 0;
  });
}

export function listRoutes(bridgeId: string): BridgeRouteRow[] {
  return queryAll<BridgeRouteRow>("SELECT * FROM bridge_routes WHERE bridge_id=? ORDER BY created_at ASC", bridgeId);
}

export function getRoute(id: string): BridgeRouteRow | null {
  return queryOne<BridgeRouteRow>("SELECT * FROM bridge_routes WHERE id=?", id);
}

export function findRoute(bridgeId: string, remoteJid: string): BridgeRouteRow | null {
  return queryOne<BridgeRouteRow>("SELECT * FROM bridge_routes WHERE bridge_id=? AND remote_jid=?", bridgeId, remoteJid);
}

export function createRoute(input: {
  bridge_id: string;
  remote_jid: string; // Specific JID or '*' catch-all
  agent_id: string;
  label?: string | null;
  silent_mode?: boolean;
  respond_to?: "user" | "counterpart" | "device";
  batch_window_ms?: number;
}): BridgeRouteRow {
  const id = randomUUID();
  const t = now();
  const silent = input.silent_mode ? 1 : 0;
  const respondTo = input.respond_to ?? "counterpart";
  const batchWindowMs = input.batch_window_ms ?? 0;
  runSql(
    `INSERT INTO bridge_routes (id, bridge_id, remote_jid, agent_id, label, silent_mode, respond_to, batch_window_ms, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    id, input.bridge_id, input.remote_jid, input.agent_id, input.label ?? null, silent, respondTo, batchWindowMs, t, t,
  );
  return {
    id, bridge_id: input.bridge_id, remote_jid: input.remote_jid, agent_id: input.agent_id, label: input.label ?? null,
    silent_mode: silent, respond_to: respondTo, batch_window_ms: batchWindowMs, last_seen_ts: null, created_at: t, updated_at: t,
  };
}

export function updateRoute(
  id: string,
  patch: Partial<Pick<BridgeRouteRow, "remote_jid" | "agent_id" | "label" | "respond_to" | "batch_window_ms">> & { silent_mode?: boolean },
): BridgeRouteRow | null {
  const existing = getRoute(id);
  if (!existing) return null;
  const merged: BridgeRouteRow = {
    ...existing,
    remote_jid: patch.remote_jid ?? existing.remote_jid,
    agent_id: patch.agent_id ?? existing.agent_id,
    label: patch.label !== undefined ? patch.label : existing.label,
    silent_mode: patch.silent_mode !== undefined ? (patch.silent_mode ? 1 : 0) : existing.silent_mode,
    respond_to: patch.respond_to ?? existing.respond_to,
    batch_window_ms: patch.batch_window_ms ?? existing.batch_window_ms,
    updated_at: now(),
  };
  runSql(
    "UPDATE bridge_routes SET remote_jid=?, agent_id=?, label=?, silent_mode=?, respond_to=?, batch_window_ms=?, updated_at=? WHERE id=?",
    merged.remote_jid, merged.agent_id, merged.label, merged.silent_mode, merged.respond_to, merged.batch_window_ms,
    merged.updated_at, id,
  );
  return merged;
}

export function deleteRoute(id: string): boolean {
  return withDbTransaction(() => {
    deleteBridgeBatchesForRoute(id);
    return runSql("DELETE FROM bridge_routes WHERE id=?", id) > 0;
  });
}

export function bumpRouteLastSeenTs(bridgeId: string, remoteJid: string, ts: number): void {
  if (!Number.isFinite(ts) || ts <= 0) return;
  runSql(
    "UPDATE bridge_routes SET last_seen_ts=? WHERE bridge_id=? AND remote_jid=? AND (last_seen_ts IS NULL OR last_seen_ts < ?)",
    ts, bridgeId, remoteJid, ts,
  );
}

export function getRouteLastSeenTsMap(bridgeId: string): Map<string, number> {
  const rows = queryAll<{ remote_jid: string; last_seen_ts: number }>(
    "SELECT remote_jid, last_seen_ts FROM bridge_routes WHERE bridge_id=? AND last_seen_ts IS NOT NULL", bridgeId,
  );
  return new Map(rows.map((r) => [r.remote_jid, r.last_seen_ts]));
}

export function listIgnores(bridgeId: string): BridgeIgnoreRow[] {
  return queryAll<BridgeIgnoreRow>("SELECT * FROM bridge_ignores WHERE bridge_id=? ORDER BY created_at ASC", bridgeId);
}

export function isIgnored(bridgeId: string, remoteJid: string): boolean {
  return !!queryOne("SELECT 1 FROM bridge_ignores WHERE bridge_id=? AND remote_jid=? LIMIT 1", bridgeId, remoteJid);
}

export function addIgnore(input: { bridge_id: string; remote_jid: string; label?: string | null }): BridgeIgnoreRow {
  const id = randomUUID();
  const t = now();
  runSql("INSERT INTO bridge_ignores (id, bridge_id, remote_jid, label, created_at) VALUES (?, ?, ?, ?, ?)",
    id, input.bridge_id, input.remote_jid, input.label ?? null, t);
  return { id, bridge_id: input.bridge_id, remote_jid: input.remote_jid, label: input.label ?? null, created_at: t };
}

export function removeIgnore(bridgeId: string, remoteJid: string): boolean {
  return runSql("DELETE FROM bridge_ignores WHERE bridge_id=? AND remote_jid=?", bridgeId, remoteJid) > 0;
}
