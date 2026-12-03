import type { AppEvent } from "@/lib/notifications/bus";

/**
 * Stable event-type slugs exposed as bridge `remote_jid`s; a route for a slug
 * is the subscription. Terminal statuses get their own slug so a route can
 * subscribe to failures alone.
 */
export const SYSTEM_EVENT_LABELS = {
  task_completed: "Scheduled task completed",
  task_failed: "Scheduled task failed",
  task_skipped: "Scheduled task skipped",
  task_cancelled: "Scheduled task cancelled",
  task_expired: "Scheduled task expired",
  run_completed: "Agent run completed",
  run_failed: "Agent run failed",
  health_alert: "Integration health alert",
  health_recovered: "Integration recovered",
  bridge_unrouted: "Unrouted bridge message",
  bridge_status: "Bridge status changed",
  bridge_message_received: "Bridge reply received",
} as const satisfies Record<string, string>;

export type SystemEventType = keyof typeof SYSTEM_EVENT_LABELS;

export const SYSTEM_EVENT_TYPES = Object.keys(SYSTEM_EVENT_LABELS) as SystemEventType[];

export interface MappedSystemEvent {
  event_type: SystemEventType;
  label: string;
  text: string;
  message_id: string;
  ts: number;
  /** Sources used to suppress self-loops (see the adapter's `isSelfEvent`). */
  source_agent_id: string | null;
  source_thread_id: string | null;
  source_bridge_id: string | null;
}

type TaskStatus = Extract<AppEvent, { type: "task_completed" }>["status"];

const TASK_STATUS_EVENT_TYPES: Record<TaskStatus, SystemEventType> = {
  done: "task_completed",
  error: "task_failed",
  skipped: "task_skipped",
  cancelled: "task_cancelled",
  expired: "task_expired",
};

const EVENT_INSTRUCTION =
  "This is an internal Jarela system event, not a message from a person. Do not answer it conversationally; take only the actions your agent instructions require and surface a concise update to the user only when it is genuinely useful.";

function clip(value: string | null | undefined, max = 300): string {
  if (!value) return "";
  const flat = value.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

function detailLines(fields: Array<[string, string | null | undefined]>): string {
  return fields
    .map(([label, value]) => {
      const text = clip(value);
      return text ? `${label}: ${text}` : "";
    })
    .filter(Boolean)
    .join("\n");
}

function eventText(label: string, eventType: SystemEventType, detail: string): string {
  return [`System event: ${label} (${eventType}).`, detail, EVENT_INSTRUCTION]
    .filter(Boolean)
    .join("\n\n");
}

function messageId(kind: string, value: string, ts: number): string {
  return `${kind}:${value}:${ts}`;
}

interface EventMapping {
  event_type: SystemEventType;
  details: Array<[string, string | null | undefined]>;
  id: [kind: string, value: string];
  agent?: string | null;
  thread?: string | null;
  bridge?: string | null;
}

function describeEvent(event: AppEvent): EventMapping | null {
  switch (event.type) {
    case "task_completed":
      return {
        event_type: TASK_STATUS_EVENT_TYPES[event.status],
        details: [
          ["Status", event.status],
          ["Task", event.prompt],
          ["Agent", event.agent_id],
          ["Thread", event.thread_id],
          ["Error", event.error],
          ["Preview", event.preview],
        ],
        id: ["task", `${event.task_id}:${event.status}`],
        agent: event.agent_id,
        thread: event.thread_id,
      };
    case "run_completed":
      return {
        event_type: event.status === "error" ? "run_failed" : "run_completed",
        details: [
          ["Status", event.status],
          ["Agent", event.agent_id],
          ["Thread", event.thread_id],
          ["Preview", event.preview],
        ],
        id: ["run", `${event.thread_id}:${event.status}`],
        agent: event.agent_id,
        thread: event.thread_id,
      };
    case "health_alert":
      return {
        event_type: event.status === "recovered" ? "health_recovered" : "health_alert",
        details: [
          ["Probe", event.label],
          ["Category", event.category],
          ["Status", event.status],
          ["Error", event.error],
        ],
        id: ["health", `${event.probe}:${event.status}`],
      };
    case "bridge_unrouted":
      return {
        event_type: "bridge_unrouted",
        details: [
          ["Bridge", event.bridge_id],
          ["Chat", event.remote_jid],
          ["Sender", event.push_name],
          ["Preview", event.preview],
        ],
        id: ["bridge-unrouted", `${event.bridge_id}:${event.remote_jid}`],
        bridge: event.bridge_id,
      };
    case "bridge_status":
      return {
        event_type: "bridge_status",
        details: [
          ["Bridge", event.bridge_id],
          ["Status", event.status],
          ["Paired as", event.paired_id],
          ["Error", event.error],
        ],
        id: ["bridge-status", event.bridge_id],
        bridge: event.bridge_id,
      };
    case "bridge_message_received":
      return {
        event_type: "bridge_message_received",
        details: [
          ["Bridge", event.bridge_id],
          ["Chat", event.remote_jid],
          ["From", event.push_name],
          ["Thread", event.thread_id],
          ["Preview", event.preview],
        ],
        id: ["bridge-message", `${event.bridge_id}:${event.remote_jid}`],
        agent: event.agent_id,
        thread: event.thread_id,
        bridge: event.bridge_id,
      };
    default:
      return null;
  }
}

/**
 * Map a notification-bus event to an inbound bridge message. Returns null for
 * bus events intentionally not exposed (`automation_activity`,
 * `thread_message_added`): they fire too often and can feed back into the
 * bridge dispatcher.
 */
export function mapSystemEvent(event: AppEvent): MappedSystemEvent | null {
  const mapping = describeEvent(event);
  if (!mapping || !("ts" in event)) return null;
  const label = SYSTEM_EVENT_LABELS[mapping.event_type];
  return {
    event_type: mapping.event_type,
    label,
    text: eventText(label, mapping.event_type, detailLines(mapping.details)),
    message_id: messageId(mapping.id[0], mapping.id[1], event.ts),
    ts: event.ts,
    source_agent_id: mapping.agent ?? null,
    source_thread_id: mapping.thread ?? null,
    source_bridge_id: mapping.bridge ?? null,
  };
}
