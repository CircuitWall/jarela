// Shared, browser-safe formatting for notification events. The page hook and
// the server Web Push sender both call this so a foreground alert and a
// background push carry the same title, body, tag, and click target.

export interface NotificationEventLike {
  type: string;
  ts?: number;
  thread_id?: string;
  agent_id?: string | null;
  preview?: string;
  error?: string;
  status?: string;
  silent?: boolean;
  cancel_actor?: "user" | "system";
  cancel_reason?: string;
  task_id?: string;
  prompt?: string;
  bridge_id?: string;
  remote_jid?: string;
  push_name?: string | null;
  is_group?: boolean;
}

export interface FormattedNotification {
  title: string;
  body: string;
  kind: "info" | "success" | "error";
  source: "run" | "task" | "bridge";
  sourceLabel: string;
  tag: string;
  agentId: string | null;
  threadId: string | null;
  url: string;
}

export function notificationClickUrl(
  agentId: string | null | undefined,
  threadId: string | null | undefined,
): string {
  const params = new URLSearchParams();
  if (agentId) params.set("agent", agentId);
  if (agentId && threadId) params.set("thread", threadId);
  const query = params.toString();
  return query ? `/?${query}` : "/";
}

// The same eligibility as the page hook: scheduled-task skipped/silent runs
// stay quiet, while errors and expired runs always notify.
export function isNotifiableEvent(event: NotificationEventLike): boolean {
  if (event.type === "task_completed") {
    const status = event.status ?? "";
    if (status === "skipped") return false;
    if (event.silent && status !== "error" && status !== "expired") return false;
    return true;
  }
  return event.type === "run_completed" || event.type === "bridge_message_received";
}

export function formatNotificationEvent(
  event: NotificationEventLike,
  resolveAgentName: (id: string | null) => string,
): FormattedNotification | null {
  if (event.type === "run_completed") {
    const name = resolveAgentName(event.agent_id ?? null);
    const failed = event.status === "error";
    return {
      title: failed ? `${name} — error` : `${name} replied`,
      body: event.preview || (failed ? "Run failed." : "Response ready."),
      kind: failed ? "error" : "info",
      source: "run",
      sourceLabel: "Reply",
      tag: `run:${event.thread_id ?? ""}`,
      agentId: event.agent_id ?? null,
      threadId: event.thread_id ?? null,
      url: notificationClickUrl(event.agent_id, event.thread_id),
    };
  }

  if (event.type === "task_completed") {
    const name = resolveAgentName(event.agent_id ?? null);
    const formatted = formatTask(event, name);
    return {
      ...formatted,
      source: "task",
      sourceLabel: "Scheduled task",
      tag: `task:${event.task_id ?? ""}`,
      agentId: event.agent_id ?? null,
      threadId: event.thread_id ?? null,
      url: notificationClickUrl(event.agent_id, event.thread_id),
    };
  }

  if (event.type === "bridge_message_received") {
    const name = resolveAgentName(event.agent_id ?? null);
    const who = event.push_name || event.remote_jid || "";
    return {
      title: `${event.is_group ? `${who} (group)` : who} → ${name}`,
      body: event.preview || "(no reply)",
      kind: "info",
      source: "bridge",
      sourceLabel: event.is_group ? "WhatsApp group" : "WhatsApp",
      tag: `bridge:${event.bridge_id ?? ""}:${event.remote_jid ?? ""}`,
      agentId: event.agent_id ?? null,
      threadId: event.thread_id ?? null,
      url: notificationClickUrl(event.agent_id, event.thread_id),
    };
  }

  return null;
}

function formatTask(
  event: NotificationEventLike,
  name: string,
): Pick<FormattedNotification, "title" | "body" | "kind"> {
  const status = event.status ?? "";
  if (status === "expired") {
    return {
      title: `${name} — background task expired`,
      body: "The queued check became stale before it could start.",
      kind: "error",
    };
  }
  if (status === "cancelled" && event.cancel_actor === "system") {
    return {
      title: `${name} — background task cancelled by the system`,
      body: event.cancel_reason ? `Stopped automatically: ${event.cancel_reason}.` : "Stopped automatically before it finished.",
      kind: "info",
    };
  }
  if (status === "cancelled") {
    return { title: `${name} — background task cancelled`, body: "The active check was stopped.", kind: "info" };
  }
  if (status === "error") {
    return { title: `${name} — scheduled task failed`, body: event.error ?? "Task failed.", kind: "error" };
  }
  return { title: `${name} — scheduled task completed`, body: event.preview || "(no output)", kind: "success" };
}
