import type {
  AutomationActivityDisposition,
  AutomationActivityMetadata,
  AutomationActivitySource,
  AutomationActivityState,
} from "@/api/types";
import { withDbTransaction } from "@/lib/db/transaction";
import { addMessage, touchThread, updateMessageContent, type MessageRow } from "@/lib/stores/threads";
import { parseJsonObjectColumn, queryAll, queryOne, runSql } from "./sql";

const MESSAGE_COLS = "rowid AS seq, msg_id, thread_id, role, content, created_at, tool_events, category, metadata, transcript_status, status_reason";

export interface CreateAutomationActivityInput {
  threadId: string;
  sourceKind: AutomationActivitySource;
  sourceId: string;
  label: string;
  state?: AutomationActivityState;
  detail?: string;
}

export interface UpdateAutomationActivityInput {
  state?: AutomationActivityState;
  disposition?: AutomationActivityDisposition;
  preview?: string;
  error?: string;
  detail?: string;
  cancel_actor?: "user" | "system";
  cancel_reason?: string;
}

export interface ListAutomationActivitiesOptions {
  sourceKind?: AutomationActivitySource;
  sourceId?: string;
  disposition?: AutomationActivityDisposition;
  limit?: number;
}

export interface AutomationActivityRecord {
  messageId: string;
  threadId: string;
  createdAt: string;
  activity: AutomationActivityMetadata;
}

export function listRecentMaterialAutomationActivities(
  threadId: string,
  limit = 8,
): AutomationActivityMetadata[] {
  if (limit <= 0) return [];
  const rows = queryAll<{ metadata: string }>(
    `SELECT metadata FROM messages
     WHERE thread_id=? AND metadata IS NOT NULL
       AND instr(metadata, '"automation_activity"') > 0
     ORDER BY rowid DESC
     LIMIT 100`,
    threadId,
  );
  const material = rows
    .map((row) => parseActivity(row.metadata))
    .filter((activity): activity is AutomationActivityMetadata => (
      activity?.state === "complete"
      && (
        activity.disposition === "action"
        || activity.disposition === "needs_approval"
        || activity.disposition === "failed"
      )
    ));
  return material.slice(0, limit);
}

const AUTOMATION_ACTIVITY_SOURCES: readonly AutomationActivitySource[] = [
  "scheduled_task",
  "watcher",
  "bridge",
];
const DEFAULT_AUTOMATION_ACTIVITY_LIMIT = 20;
const MAX_AUTOMATION_ACTIVITY_LIMIT = 100;

/**
 * Read completed automation ledger rows newest first. This is the
 * cross-source, cross-thread reader behind `list_automation_activity`; the
 * per-thread `listRecentMaterialAutomationActivities` above stays scoped to
 * chat context. No schema or write path is involved.
 */
export function listAutomationActivities(
  options: ListAutomationActivitiesOptions = {},
): AutomationActivityRecord[] {
  const requestedLimit = Number.isFinite(options.limit) ? Number(options.limit) : DEFAULT_AUTOMATION_ACTIVITY_LIMIT;
  const limit = Math.min(MAX_AUTOMATION_ACTIVITY_LIMIT, Math.max(1, Math.trunc(requestedLimit)));
  const sourceKinds = options.sourceKind ? [options.sourceKind] : [...AUTOMATION_ACTIVITY_SOURCES];
  const conditions = [
    `category IN (${sourceKinds.map(() => "?").join(",")})`,
    "metadata IS NOT NULL",
    `instr(metadata, '"automation_activity"') > 0`,
    `CASE WHEN json_valid(metadata) THEN json_extract(metadata, '$.automation_activity.state') END = 'complete'`,
  ];
  const params: Array<string | number> = [...sourceKinds];
  if (options.sourceId) {
    conditions.push(
      `CASE WHEN json_valid(metadata) THEN json_extract(metadata, '$.automation_activity.source_id') END = ?`,
    );
    params.push(options.sourceId);
  }
  if (options.disposition) {
    conditions.push(
      `CASE WHEN json_valid(metadata) THEN json_extract(metadata, '$.automation_activity.disposition') END = ?`,
    );
    params.push(options.disposition);
  }
  params.push(limit);

  const rows = queryAll<{ msg_id: string; thread_id: string; created_at: string; metadata: string }>(
    `SELECT msg_id, thread_id, created_at, metadata
     FROM messages
     WHERE ${conditions.join(" AND ")}
     ORDER BY created_at DESC, rowid DESC
     LIMIT ?`,
    ...params,
  );

  const records: AutomationActivityRecord[] = [];
  for (const row of rows) {
    const activity = parseActivity(row.metadata);
    if (!activity) continue;
    records.push({ messageId: row.msg_id, threadId: row.thread_id, createdAt: row.created_at, activity });
  }
  return records;
}

const now = () => new Date().toISOString();

function activityContent(activity: AutomationActivityMetadata): string {
  if (activity.state === "queued") return `${activity.label}: queued`;
  if (activity.state === "checking") return `${activity.label}: checking`;
  switch (activity.disposition) {
    case "action": return `${activity.label}: action taken`;
    case "no_action": return `${activity.label}: no action needed`;
    case "needs_approval": return `${activity.label}: needs approval`;
    case "failed": return `${activity.label}: failed`;
    case "cancelled": return activity.cancel_actor === "system"
      ? `${activity.label}: cancelled by the system`
      : `${activity.label}: cancelled`;
    case "expired": return `${activity.label}: expired`;
    default: return `${activity.label}: complete`;
  }
}

function parseActivity(raw: string | null | undefined): AutomationActivityMetadata | null {
  const activity = parseJsonObjectColumn(raw)?.automation_activity as AutomationActivityMetadata | undefined;
  if (activity?.version !== 1 || typeof activity.source_id !== "string" || typeof activity.source_kind !== "string") {
    return null;
  }
  return activity;
}

function getActivityMessage(messageId: string): MessageRow | null {
  return queryOne<MessageRow>(`SELECT ${MESSAGE_COLS} FROM messages WHERE msg_id=?`, messageId);
}

function writeActivity(messageId: string, activity: AutomationActivityMetadata): void {
  updateMessageContent(messageId, activityContent(activity), {
    metadata: { automation_activity: activity },
  });
}

export function createAutomationActivity(input: CreateAutomationActivityInput): MessageRow {
  const timestamp = now();
  const activity: AutomationActivityMetadata = {
    version: 1,
    source_kind: input.sourceKind,
    source_id: input.sourceId,
    label: input.label,
    state: input.state ?? "checking",
    occurrence_count: 1,
    first_at: timestamp,
    last_at: timestamp,
    ...(input.detail ? { detail: input.detail } : {}),
  };
  const row = addMessage(
    input.threadId,
    "assistant",
    activityContent(activity),
    null,
    input.sourceKind,
    { automation_activity: activity },
  );
  touchThread(input.threadId);
  return row;
}

export function updateAutomationActivity(
  messageId: string,
  patch: UpdateAutomationActivityInput,
): MessageRow | null {
  const row = getActivityMessage(messageId);
  const existing = parseActivity(row?.metadata);
  if (!row || !existing) return null;
  const activity: AutomationActivityMetadata = {
    ...existing,
    ...patch,
    last_at: now(),
  };
  writeActivity(messageId, activity);
  touchThread(row.thread_id);
  return getActivityMessage(messageId);
}

function collapseNoAction(messageId: string): MessageRow | null {
  const currentRow = getActivityMessage(messageId);
  const current = parseActivity(currentRow?.metadata);
  if (!currentRow || !current || current.disposition !== "no_action") return currentRow;

  const priorRows = queryAll<MessageRow>(
    `SELECT ${MESSAGE_COLS}
     FROM messages
     WHERE thread_id=? AND rowid < (SELECT rowid FROM messages WHERE msg_id=?)
     ORDER BY rowid DESC
     LIMIT 50`,
    currentRow.thread_id, currentRow.msg_id,
  );

  let priorRow: MessageRow | null = null;
  let prior: AutomationActivityMetadata | null = null;
  for (const row of priorRows) {
    const activity = parseActivity(row.metadata);
    if (!activity) break;
    if (
      activity.source_kind === current.source_kind
      && activity.source_id === current.source_id
      && activity.disposition === "no_action"
    ) {
      priorRow = row;
      prior = activity;
    }
    break;
  }
  if (!priorRow || !prior) return currentRow;

  const merged: AutomationActivityMetadata = {
    ...prior,
    state: "complete",
    disposition: "no_action",
    occurrence_count: prior.occurrence_count + current.occurrence_count,
    last_at: current.last_at,
    detail: current.detail ?? prior.detail,
    preview: current.preview ?? prior.preview,
  };

  withDbTransaction(() => {
    updateMessageContent(priorRow!.msg_id, activityContent(merged), {
      created_at: currentRow.created_at,
      metadata: { automation_activity: merged },
    });
    runSql("DELETE FROM messages WHERE msg_id=?", messageId);
    runSql("UPDATE threads SET message_count=MAX(0, message_count-1), updated_at=? WHERE thread_id=?", merged.last_at, currentRow.thread_id);
  });
  return getActivityMessage(priorRow.msg_id);
}

export function finalizeAutomationActivity(
  messageId: string,
  input: Omit<UpdateAutomationActivityInput, "state"> & {
    disposition: AutomationActivityDisposition;
  },
): MessageRow | null {
  const row = updateAutomationActivity(messageId, {
    ...input,
    state: "complete",
  });
  if (!row || input.disposition !== "no_action") return row;
  return collapseNoAction(messageId);
}
