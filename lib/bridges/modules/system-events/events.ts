import type { AppEvent } from "@/lib/notifications/bus";

/**
 * Event-type identifiers exposed as bridge `remote_jid`s.
 *
 * Each notification event is mapped to exactly one stable slug. A bridge
 * route for that slug is the subscription: if no route (and no `*`
 * catch-all) exists, the event is never forwarded to an agent.
 *
 * `task_completed` is split by terminal status, and `run_completed` /
 * `health_alert` similarly, so a route can subscribe to failures without
 * also receiving successful runs.
 */
export const SYSTEM_EVENT_TYPES = [
  "task_completed",
  "task_failed",
  "task_skipped",
  "task_cancelled",
  "task_expired",
  "run_completed",
  "run_failed",
  "health_alert",
  "health_recovered",
  "bridge_unrouted",
  "bridge_status",
  "bridge_message_received",
] as const;

export type SystemEventType = (typeof SYSTEM_EVENT_TYPES)[number];

export const SYSTEM_EVENT_LABELS: Record<SystemEventType, string> = {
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
};

export interface MappedSystemEvent {
  event_type: SystemEventType;
  label: string;
  text: string;
  message_id: string;
  ts: number;
  /** Agent whose run produced this event; used to suppress run-completion self-loops. */
  source_agent_id: string | null;
  source_thread_id: string | null;
  /** Bridge whose activity produced this event; used to suppress bridge self-loops. */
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
  return [
    `System event: ${label} (${eventType}).`,
    detail,
    EVENT_INSTRUCTION,
  ]
    .filter(Boolean)
    .join("\n\n");
}

function messageId(kind: string, value: string, ts: number): string {
  return `${kind}:${value}:${ts}`;
}

/**
 * Map a notification-bus event to an inbound bridge message. Returns null
 * for bus events that are intentionally not exposed as system events
 * (`automation_activity`, `thread_message_added`), which fire too often to
 * be useful as agent turns and can feed back into the bridge dispatcher.
 */
export function mapSystemEvent(event: AppEvent): MappedSystemEvent | null {
  switch (event.type) {
    case "task_completed": {
      const eventType = TASK_STATUS_EVENT_TYPES[event.status];
      const label = SYSTEM_EVENT_LABELS[eventType];
      return {
        event_type: eventType,
        label,
        text: eventText(
          label,
          eventType,
          detailLines([
            ["Status", event.status],
            ["Task", event.prompt],
            ["Agent", event.agent_id],
            ["Thread", event.thread_id],
            ["Error", event.error],
            ["Preview", event.preview],
          ]),
        ),
        message_id: messageId("task", `${event.task_id}:${event.status}`, event.ts),
        ts: event.ts,
        source_agent_id: event.agent_id,
        source_thread_id: event.thread_id,
        source_bridge_id: null,
      };
    }

    case "run_completed": {
      const eventType: SystemEventType = event.status === "error" ? "run_failed" : "run_completed";
      const label = SYSTEM_EVENT_LABELS[eventType];
      return {
        event_type: eventType,
        label,
        text: eventText(
          label,
          eventType,
          detailLines([
            ["Status", event.status],
            ["Agent", event.agent_id],
            ["Thread", event.thread_id],
            ["Preview", event.preview],
          ]),
        ),
        message_id: messageId("run", `${event.thread_id}:${event.status}`, event.ts),
        ts: event.ts,
        source_agent_id: event.agent_id,
        source_thread_id: event.thread_id,
        source_bridge_id: null,
      };
    }

    case "health_alert": {
      const eventType: SystemEventType = event.status === "recovered" ? "health_recovered" : "health_alert";
      const label = SYSTEM_EVENT_LABELS[eventType];
      return {
        event_type: eventType,
        label,
        text: eventText(
          label,
          eventType,
          detailLines([
            ["Probe", event.label],
            ["Category", event.category],
            ["Status", event.status],
            ["Error", event.error],
          ]),
        ),
        message_id: messageId("health", `${event.probe}:${event.status}`, event.ts),
        ts: event.ts,
        source_agent_id: null,
        source_thread_id: null,
        source_bridge_id: null,
      };
    }

    case "bridge_unrouted": {
      const label = SYSTEM_EVENT_LABELS.bridge_unrouted;
      return {
        event_type: "bridge_unrouted",
        label,
        text: eventText(
          label,
          "bridge_unrouted",
          detailLines([
            ["Bridge", event.bridge_id],
            ["Chat", event.remote_jid],
            ["Sender", event.push_name],
            ["Preview", event.preview],
          ]),
        ),
        message_id: messageId("bridge-unrouted", `${event.bridge_id}:${event.remote_jid}`, event.ts),
        ts: event.ts,
        source_agent_id: null,
        source_thread_id: null,
        source_bridge_id: event.bridge_id,
      };
    }

    case "bridge_status": {
      const label = SYSTEM_EVENT_LABELS.bridge_status;
      return {
        event_type: "bridge_status",
        label,
        text: eventText(
          label,
          "bridge_status",
          detailLines([
            ["Bridge", event.bridge_id],
            ["Status", event.status],
            ["Paired as", event.paired_id],
            ["Error", event.error],
          ]),
        ),
        message_id: messageId("bridge-status", event.bridge_id, event.ts),
        ts: event.ts,
        source_agent_id: null,
        source_thread_id: null,
        source_bridge_id: event.bridge_id,
      };
    }

    case "bridge_message_received": {
      const label = SYSTEM_EVENT_LABELS.bridge_message_received;
      return {
        event_type: "bridge_message_received",
        label,
        text: eventText(
          label,
          "bridge_message_received",
          detailLines([
            ["Bridge", event.bridge_id],
            ["Chat", event.remote_jid],
            ["From", event.push_name],
            ["Thread", event.thread_id],
            ["Preview", event.preview],
          ]),
        ),
        message_id: messageId("bridge-message", `${event.bridge_id}:${event.remote_jid}`, event.ts),
        ts: event.ts,
        source_agent_id: event.agent_id,
        source_thread_id: event.thread_id,
        source_bridge_id: event.bridge_id,
      };
    }

    default:
      return null;
  }
}
