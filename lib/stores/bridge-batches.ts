/**
 * Persisted inbound-message batches for per-route batching (ADR-0151).
 *
 * A group is `(bridge_id, remote_jid, batch_key, flush_at)`; `batch_key`
 * encodes sender identity plus message role. `bridge_routes.batch_window_ms`
 * (0 disables) sets the fixed window from the first buffered message.
 *
 * Retention: rows are deleted when the dispatcher claims a group on flush,
 * cascade when a route or bridge is deleted, and the dispatcher prunes rows
 * received more than seven days ago on resume.
 */
import { randomUUID } from "node:crypto";
import { withDbTransaction } from "@/lib/db/transaction";
import { queryAll, queryOne, runSql } from "./sql";

export interface BridgeBatchMessageRow {
  id: string;
  bridge_id: string;
  remote_jid: string;
  route_id: string | null;
  batch_key: string;
  role: string;
  sender_jid: string | null;
  sender_name: string | null;
  push_name: string | null;
  chat_name: string | null;
  is_group: number; // 0 | 1
  participant_jid: string | null;
  text: string;
  attachments: string | null;
  message_id: string | null;
  source_timestamp: string | null;
  received_at: string;
  flush_at: string;
}

export interface BridgeBatchGroupRow {
  bridge_id: string;
  remote_jid: string;
  route_id: string | null;
  batch_key: string;
  role: string;
  sender_name: string | null;
  flush_at: string;
  count: number;
  chars: number;
  first_received_at: string;
}

export interface EnqueueBridgeBatchInput {
  bridge_id: string;
  remote_jid: string;
  route_id: string | null;
  batch_key: string;
  role: string;
  sender_jid: string | null;
  sender_name: string | null;
  push_name: string | null;
  chat_name: string | null;
  is_group: boolean;
  participant_jid: string | null;
  text: string;
  attachments: string | null;
  message_id: string | null;
  source_timestamp: string | null;
  window_ms: number;
  max_messages: number;
  max_chars: number;
  now_ms?: number;
}

export interface EnqueueBridgeBatchResult {
  flush_at: string;
  started_new_group: boolean;
  group: BridgeBatchGroupRow;
}

interface OpenGroupRow {
  flush_at: string;
  count: number;
  chars: number;
}

const GROUP_AGGREGATES = `
  SELECT bridge_id, remote_jid, MAX(route_id) AS route_id, batch_key,
         MAX(role) AS role, MAX(sender_name) AS sender_name, flush_at,
         COUNT(*) AS count, COALESCE(SUM(LENGTH(text)), 0) AS chars,
         MIN(received_at) AS first_received_at
  FROM bridge_batch_messages`;

const GROUP_BY_AND_ORDER = `
  GROUP BY bridge_id, remote_jid, batch_key, flush_at
  ORDER BY flush_at ASC, bridge_id ASC, remote_jid ASC, batch_key ASC`;

const GROUP_KEY_WHERE = "bridge_id=? AND remote_jid=? AND batch_key=? AND flush_at=?";

function getGroup(input: {
  bridge_id: string;
  remote_jid: string;
  batch_key: string;
  flush_at: string;
}): BridgeBatchGroupRow | null {
  return queryOne<BridgeBatchGroupRow>(
    `${GROUP_AGGREGATES} WHERE ${GROUP_KEY_WHERE}
     GROUP BY bridge_id, remote_jid, batch_key, flush_at`,
    input.bridge_id, input.remote_jid, input.batch_key, input.flush_at,
  );
}

/**
 * Append a message to the sender's most recently opened group when its fixed
 * window is still open and both caps allow it; otherwise start a new group
 * whose window ends `window_ms` after this message.
 */
export function enqueueBridgeBatchMessage(input: EnqueueBridgeBatchInput): EnqueueBridgeBatchResult {
  return withDbTransaction(() => {
    const nowMs = input.now_ms ?? Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const open = queryOne<OpenGroupRow>(
      `SELECT flush_at, COUNT(*) AS count, COALESCE(SUM(LENGTH(text)), 0) AS chars
       FROM bridge_batch_messages
       WHERE bridge_id=? AND remote_jid=? AND batch_key=? AND flush_at > ?
       GROUP BY flush_at
       ORDER BY flush_at DESC
       LIMIT 1`,
      input.bridge_id, input.remote_jid, input.batch_key, nowIso,
    );
    // Texts are joined with a blank line on flush, so a joining message also
    // costs two characters when the group already holds one.
    const textChars = Array.from(input.text).length;
    const fits = open !== null
      && open.count < input.max_messages
      && open.chars + textChars + (open.count > 0 ? 2 : 0) <= input.max_chars;
    const flushAt = fits && open
      ? open.flush_at
      : new Date(nowMs + input.window_ms).toISOString();
    runSql(
      `INSERT INTO bridge_batch_messages
       (id, bridge_id, remote_jid, route_id, batch_key, role, sender_jid, sender_name,
        push_name, chat_name, is_group, participant_jid, text, attachments, message_id,
        source_timestamp, received_at, flush_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      randomUUID(), input.bridge_id, input.remote_jid, input.route_id, input.batch_key,
      input.role, input.sender_jid, input.sender_name, input.push_name, input.chat_name,
      input.is_group ? 1 : 0, input.participant_jid, input.text, input.attachments,
      input.message_id, input.source_timestamp, nowIso, flushAt,
    );
    const group = getGroup({
      bridge_id: input.bridge_id,
      remote_jid: input.remote_jid,
      batch_key: input.batch_key,
      flush_at: flushAt,
    });
    if (!group) throw new Error("Bridge batch group was not readable after insert");
    return { flush_at: flushAt, started_new_group: !fits, group };
  });
}

export function listOpenBridgeBatchGroups(bridge_id?: string): BridgeBatchGroupRow[] {
  if (bridge_id === undefined) {
    return queryAll<BridgeBatchGroupRow>(`${GROUP_AGGREGATES} ${GROUP_BY_AND_ORDER}`);
  }
  return queryAll<BridgeBatchGroupRow>(
    `${GROUP_AGGREGATES} WHERE bridge_id=? ${GROUP_BY_AND_ORDER}`,
    bridge_id,
  );
}

export function listBridgeBatchMessages(input: {
  bridge_id: string;
  remote_jid: string;
  batch_key: string;
  flush_at: string;
}): BridgeBatchMessageRow[] {
  return queryAll<BridgeBatchMessageRow>(
    `SELECT * FROM bridge_batch_messages WHERE ${GROUP_KEY_WHERE}
     ORDER BY received_at ASC, rowid ASC`,
    input.bridge_id, input.remote_jid, input.batch_key, input.flush_at,
  );
}

/** Claims one group for flush: deletes exactly its buffered rows. */
export function deleteBridgeBatchGroup(input: {
  bridge_id: string;
  remote_jid: string;
  batch_key: string;
  flush_at: string;
}): number {
  return runSql(
    `DELETE FROM bridge_batch_messages WHERE ${GROUP_KEY_WHERE}`,
    input.bridge_id, input.remote_jid, input.batch_key, input.flush_at,
  );
}

export function deleteBridgeBatchesForBridge(bridge_id: string): number {
  return runSql("DELETE FROM bridge_batch_messages WHERE bridge_id=?", bridge_id);
}

export function deleteBridgeBatchesForRoute(route_id: string): number {
  return runSql("DELETE FROM bridge_batch_messages WHERE route_id=?", route_id);
}

export function pruneBridgeBatchMessages(cutoff_iso: string): number {
  return runSql("DELETE FROM bridge_batch_messages WHERE received_at < ?", cutoff_iso);
}
