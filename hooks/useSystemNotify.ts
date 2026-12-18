"use client";

export interface SystemNotificationData {
  agentId: string | null;
  threadId: string | null;
  url: string;
}

export interface SystemNotificationInput {
  title: string;
  body: string;
  tag?: string;
  icon?: string;
  data: SystemNotificationData;
}

const FOCUS_AGENT_EVENT = "jarela:focus-agent";
const EMPTY_DATA: SystemNotificationData = { agentId: null, threadId: null, url: "/" };

function normalizeData(data: SystemNotificationData | undefined): SystemNotificationData {
  return {
    agentId: data?.agentId ?? null,
    threadId: data?.threadId ?? null,
    url: data?.url || "/",
  };
}

function notificationOptions(input: SystemNotificationInput): NotificationOptions {
  const options: NotificationOptions = { body: input.body };
  if (input.tag !== undefined) options.tag = input.tag;
  if (input.icon !== undefined) options.icon = input.icon;
  return options;
}

async function showViaServiceWorker(
  input: SystemNotificationInput,
  data: SystemNotificationData,
): Promise<boolean> {
  if (typeof navigator === "undefined") return false;
  const container = (navigator as Navigator & { serviceWorker?: ServiceWorkerContainer }).serviceWorker;
  if (!container || typeof container.getRegistration !== "function") return false;
  try {
    const registration = await container.getRegistration();
    if (!registration || typeof registration.showNotification !== "function") return false;
    await registration.showNotification(input.title, {
      ...notificationOptions(input),
      data,
    });
    return true;
  } catch {
    return false;
  }
}

function dispatchFocus(data: SystemNotificationData) {
  try {
    if (typeof window !== "undefined") window.focus();
  } catch {
    /* window focus may be blocked */
  }
  try {
    if (typeof window !== "undefined") {
      window.dispatchEvent(new CustomEvent(FOCUS_AGENT_EVENT, {
        detail: { agentId: data.agentId, threadId: data.threadId },
      }));
    }
  } catch {
    /* ignore event dispatch failure */
  }
}

function showViaConstructor(
  input: SystemNotificationInput,
  data: SystemNotificationData,
): boolean {
  if (typeof Notification === "undefined") return false;
  const permission = (Notification as unknown as { permission?: NotificationPermission }).permission;
  if (permission !== undefined && permission !== "granted") return false;
  try {
    const notification = new Notification(input.title, notificationOptions(input));
    notification.onclick = () => {
      dispatchFocus(data);
      try {
        notification.close();
      } catch {
        /* ignore close failure */
      }
    };
    return true;
  } catch {
    return false;
  }
}

/**
 * Shows an OS notification through the service worker when one is registered,
 * falling back to the page Notification constructor. Never throws.
 */
export async function showSystemNotification(input: SystemNotificationInput): Promise<boolean> {
  try {
    const data = normalizeData(input.data ?? EMPTY_DATA);
    if (await showViaServiceWorker(input, data)) return true;
    return showViaConstructor(input, data);
  } catch {
    return false;
  }
}
