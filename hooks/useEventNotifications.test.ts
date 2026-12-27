// @vitest-environment jsdom

import { act, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useEventNotifications } from "@/hooks/useEventNotifications";
import { SERVER_ACTIVITY_UPDATE_EVENT } from "@/api/health";
import { DEFAULT_ERROR_SUMMARY } from "@/api/error-presentation";

const pushToastMock = vi.fn();
const showSystemNotificationMock = vi.fn();
const notificationSettingsMock = vi.fn();
const eventSources: FakeEventSource[] = [];

const NOT_QUIET_SETTINGS = {
  quiet_hours: { enabled: false, start: "22:00", end: "08:00" },
};

vi.mock("@/lib/ui/toasts", () => ({
  pushToast: (...args: unknown[]) => pushToastMock(...args),
}));

vi.mock("@/hooks/useSystemNotify", () => ({
  showSystemNotification: (...args: unknown[]) => showSystemNotificationMock(...args),
}));

vi.mock("@/api/client", () => ({
  api: {
    notifications: {
      settings: (...args: unknown[]) => notificationSettingsMock(...args),
      updateSettings: vi.fn(),
    },
  },
}));

class FakeEventSource {
  public onopen: ((event: Event) => void) | null = null;
  public onmessage: ((event: MessageEvent) => void) | null = null;
  public onerror: ((event: Event) => void) | null = null;

  constructor(public readonly url: string) {
    eventSources.push(this);
  }

  close() {}
}

beforeEach(() => {
  eventSources.length = 0;
  pushToastMock.mockReset();
  showSystemNotificationMock.mockReset();
  showSystemNotificationMock.mockResolvedValue(true);
  notificationSettingsMock.mockReset();
  // Non-quiet by default so existing tests stay independent of the wall clock.
  notificationSettingsMock.mockResolvedValue(NOT_QUIET_SETTINGS);
  window.localStorage.clear();
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("useEventNotifications contract", () => {
  it("exposes unified contract and reconnect command", async () => {
    vi.stubGlobal("EventSource", FakeEventSource as unknown as typeof EventSource);

    const { result } = renderHook(() =>
      useEventNotifications({
        shouldNotify: () => false,
        resolveAgentName: () => "Agent",
      }),
    );

    expect(result.current.reconnectNow).toBe(result.current.commands.reconnectNow);
    expect(result.current.connected).toBe(result.current.state.connected);

    act(() => {
      eventSources[0]?.onopen?.(new Event("open"));
      eventSources[0]?.onmessage?.(
        new MessageEvent("message", {
          data: JSON.stringify({
            type: "run_completed",
            thread_id: "t1",
            agent_id: "a1",
            status: "done",
            preview: "ok",
            ts: 123,
          }),
        }),
      );
    });

    await waitFor(() => expect(result.current.state.connected).toBe(true));
    expect(result.current.state.lastEventTs).toBe(123);
    expect(pushToastMock).not.toHaveBeenCalled();

    act(() => {
      result.current.commands.reconnectNow();
    });

    await waitFor(() => expect(eventSources.length).toBeGreaterThan(1));
  });

  it("refreshes updated activity rows and keeps silent failures visible", () => {
    vi.stubGlobal("EventSource", FakeEventSource as unknown as typeof EventSource);
    const updated = vi.fn();
    window.addEventListener("jarela:thread-updated", updated);
    const { unmount } = renderHook(() =>
      useEventNotifications({
        shouldNotify: () => true,
        resolveAgentName: () => "Agent",
      }),
    );
    const source = eventSources[0]!;

    act(() => {
      source.onmessage?.(new MessageEvent("message", {
        data: JSON.stringify({
          type: "automation_activity",
          thread_id: "t1",
          agent_id: "a1",
          ts: Date.now(),
        }),
      }));
    });
    expect((updated.mock.calls[0][0] as CustomEvent).detail).toMatchObject({
      thread_id: "t1",
      replace_existing: true,
    });
    expect(pushToastMock).not.toHaveBeenCalled();

    act(() => {
      source.onmessage?.(new MessageEvent("message", {
        data: JSON.stringify({
          type: "task_completed",
          task_id: "task-1",
          thread_id: "t1",
          agent_id: "a1",
          status: "error",
          preview: "",
          error: "boom",
          silent: true,
          ts: Date.now() + 1,
        }),
      }));
    });
    expect(pushToastMock).toHaveBeenCalledWith(expect.objectContaining({
      kind: "error",
      title: "Agent — scheduled task failed",
      body: DEFAULT_ERROR_SUMMARY,
    }));
    const toast = pushToastMock.mock.calls[0][0];
    expect(toast.body).not.toContain("boom");
    expect(toast.details).toContain("boom");
    expect(toast.dedupeKey).toEqual(expect.stringContaining("task_id=task-1"));

    unmount();
    window.removeEventListener("jarela:thread-updated", updated);
  });

  it("reports a system cancellation instead of implying the user stopped the task", async () => {
    vi.stubGlobal("EventSource", FakeEventSource as unknown as typeof EventSource);
    renderHook(() =>
      useEventNotifications({
        shouldNotify: () => true,
        resolveAgentName: () => "Agent",
      }),
    );
    const source = eventSources[0]!;

    act(() => {
      source.onmessage?.(new MessageEvent("message", {
        data: JSON.stringify({
          type: "task_completed",
          task_id: "task-2",
          thread_id: "t1",
          agent_id: "a1",
          status: "cancelled",
          cancel_actor: "system",
          cancel_reason: "the app shut down or restarted while the run was in flight",
          preview: "",
          ts: Date.now(),
        }),
      }));
    });

    await waitFor(() => expect(pushToastMock).toHaveBeenCalledWith(expect.objectContaining({
      title: "Agent — background task cancelled by the system",
      body: "Stopped automatically: the app shut down or restarted while the run was in flight.",
    })));
  });

});

describe("useEventNotifications background failures", () => {
  it("presents scheduled task failures with a human summary, details, and stable dedupe key", () => {
    vi.stubGlobal("EventSource", FakeEventSource as unknown as typeof EventSource);
    renderHook(() =>
      useEventNotifications({
        shouldNotify: () => true,
        resolveAgentName: () => "Agent",
      }),
    );
    const source = eventSources[0]!;

    const dispatchFailure = (taskId: string, error: string, ts: number) => {
      act(() => {
        source.onmessage?.(new MessageEvent("message", {
          data: JSON.stringify({
            type: "task_completed",
            task_id: taskId,
            thread_id: "t1",
            agent_id: "a1",
            status: "error",
            preview: "",
            error,
            ts,
          }),
        }));
      });
    };

    dispatchFailure("task-err", "boom", 1000);
    dispatchFailure("task-err", "boom again", 1001);
    dispatchFailure("task-other", "boom", 1002);

    const first = pushToastMock.mock.calls[0][0];
    expect(first).toMatchObject({
      kind: "error",
      title: "Agent — scheduled task failed",
      body: DEFAULT_ERROR_SUMMARY,
      code: "unknown",
    });
    expect(first.body).not.toContain("boom");
    expect(first.details).toContain("boom");
    expect(first.dedupeKey).toEqual(expect.stringContaining("task_id=task-err"));

    const second = pushToastMock.mock.calls[1][0];
    expect(second.dedupeKey).toBe(first.dedupeKey);
    expect(second.details).toContain("boom again");

    const third = pushToastMock.mock.calls[2][0];
    expect(third.dedupeKey).not.toBe(first.dedupeKey);
    expect(third.dedupeKey).toContain("task_id=task-other");
  });

  it("uses a human-friendly OS notification body for background failures", () => {
    vi.stubGlobal("EventSource", FakeEventSource as unknown as typeof EventSource);
    class GrantedNotification {
      static permission = "granted" as NotificationPermission;
    }
    vi.stubGlobal("Notification", GrantedNotification);
    renderHook(() =>
      useEventNotifications({
        shouldNotify: () => true,
        resolveAgentName: () => "Agent",
      }),
    );
    const source = eventSources[0]!;

    act(() => {
      source.onmessage?.(new MessageEvent("message", {
        data: JSON.stringify({
          type: "task_completed",
          task_id: "task-os",
          thread_id: "t1",
          agent_id: "a1",
          status: "error",
          preview: "",
          error: "boom",
          ts: 1000,
        }),
      }));
    });

    expect(showSystemNotificationMock).toHaveBeenCalledTimes(1);
    const notified = showSystemNotificationMock.mock.calls[0][0] as { title: string; body: string; tag: string };
    expect(notified).toMatchObject({
      title: "Agent — scheduled task failed",
      tag: "task:task-os",
      body: DEFAULT_ERROR_SUMMARY,
    });
    expect(notified.body).not.toContain("boom");
  });

  it("dedupes repeated run failures per thread with a human body", () => {
    vi.stubGlobal("EventSource", FakeEventSource as unknown as typeof EventSource);
    renderHook(() =>
      useEventNotifications({
        shouldNotify: () => true,
        resolveAgentName: () => "Agent",
      }),
    );
    const source = eventSources[0]!;
    const dispatchRun = (threadId: string, ts: number) => {
      act(() => {
        source.onmessage?.(new MessageEvent("message", {
          data: JSON.stringify({
            type: "run_completed",
            thread_id: threadId,
            agent_id: "a1",
            status: "error",
            preview: "",
            ts,
          }),
        }));
      });
    };

    dispatchRun("t1", 1000);
    dispatchRun("t1", 1001);
    dispatchRun("t2", 1002);

    const first = pushToastMock.mock.calls[0][0];
    expect(first).toMatchObject({
      kind: "error",
      title: "Agent — error",
      body: "The run failed before producing a response. Open the chat for details, or check the server logs.",
    });
    expect(first.details).toBeUndefined();
    expect(first.dedupeKey).toEqual(expect.stringContaining("thread_id=t1"));
    expect(pushToastMock.mock.calls[1][0].dedupeKey).toBe(first.dedupeKey);
    expect(pushToastMock.mock.calls[2][0].dedupeKey).not.toBe(first.dedupeKey);
    expect(pushToastMock.mock.calls[2][0].dedupeKey).toEqual(expect.stringContaining("thread_id=t2"));
  });
});

describe("useEventNotifications routing", () => {
  it("forwards activity updates without advancing the notification replay cursor", () => {
    vi.stubGlobal("EventSource", FakeEventSource);
    const updates: unknown[] = [];
    const onActivity = (event: Event) => updates.push((event as CustomEvent).detail);
    window.addEventListener(SERVER_ACTIVITY_UPDATE_EVENT, onActivity);
    const { result, unmount } = renderHook(() => useEventNotifications({
      shouldNotify: () => false,
      resolveAgentName: () => "Agent",
    }));

    act(() => {
      eventSources[0]!.onmessage?.(new MessageEvent("message", {
        data: JSON.stringify({ type: "activity_update", active_runs: 3 }),
      }));
    });

    expect(updates).toEqual([{ active_runs: 3 }]);
    expect(result.current.lastEventTs).toBe(0);
    expect(window.localStorage.getItem("jarela.notif.lastTs")).toBeNull();
    unmount();
    window.removeEventListener(SERVER_ACTIVITY_UPDATE_EVENT, onActivity);
  });

  it("uses the latest options without reconnecting and advances only supported replay events", () => {
    vi.stubGlobal("EventSource", FakeEventSource);
    const { result, rerender } = renderHook(({ name }) =>
      useEventNotifications({
        shouldNotify: () => true,
        resolveAgentName: () => name,
      }),
    { initialProps: { name: "Old" } });
    rerender({ name: "Current" });
    expect(eventSources).toHaveLength(1);
    const source = eventSources[0];
    act(() => {
      source.onmessage?.(new MessageEvent("message", {
        data: JSON.stringify({ type: "bridge_status", ts: 99 }),
      }));
    });
    expect(result.current.lastEventTs).toBe(99);
    expect(window.localStorage.getItem("jarela.notif.lastTs")).toBeNull();
    expect(pushToastMock).not.toHaveBeenCalled();

    act(() => {
      source.onmessage?.(new MessageEvent("message", {
        data: JSON.stringify({
          type: "run_completed", thread_id: "t1", agent_id: "a1",
          status: "done", preview: "Ready", ts: 100,
        }),
      }));
    });
    expect(pushToastMock).toHaveBeenCalledWith(expect.objectContaining({ title: "Current replied" }));
    expect(window.localStorage.getItem("jarela.notif.lastTs")).toBe("100");
  });

  it("refreshes extension activity without toasts and replaces health failures with recovery", () => {
    vi.stubGlobal("EventSource", FakeEventSource);
    renderHook(() => useEventNotifications({
      shouldNotify: () => false,
      resolveAgentName: () => "Agent",
    }));
    const source = eventSources[0];
    act(() => {
      source.onmessage?.(new MessageEvent("message", {
        data: JSON.stringify({
          type: "thread_message_added", thread_id: "t1", agent_id: "a1",
          source: "extension", ts: 100,
        }),
      }));
    });
    expect(pushToastMock).not.toHaveBeenCalled();
    for (const status of ["auth_failed", "recovered"]) {
      act(() => {
        source.onmessage?.(new MessageEvent("message", {
          data: JSON.stringify({
            type: "health_alert", category: "integration", label: "Example",
            probe: "example", status, error: null, ts: 101,
          }),
        }));
      });
    }
    expect(pushToastMock).toHaveBeenNthCalledWith(1, expect.objectContaining({
      kind: "error", ttl: 0, dedupeKey: "health:integration:Example",
    }));
    expect(pushToastMock).toHaveBeenNthCalledWith(2, expect.objectContaining({
      kind: "success", ttl: 6000, dedupeKey: "health:integration:Example",
    }));
  });

  it("uses the shared formatter for toasts and system notifications", () => {
    vi.stubGlobal("EventSource", FakeEventSource);
    class GrantedNotification {
      static permission = "granted" as NotificationPermission;
    }
    vi.stubGlobal("Notification", GrantedNotification);
    const icon = vi.fn(() => "/agents/a1.png");
    const { unmount } = renderHook(() => useEventNotifications({
      shouldNotify: () => true,
      resolveAgentName: (id) => (id === "a1" ? "Postman" : "Jarela"),
      resolveAgentIcon: icon,
    }));
    const source = eventSources[0]!;

    act(() => {
      source.onmessage?.(new MessageEvent("message", {
        data: JSON.stringify({
          type: "run_completed", thread_id: "t1", agent_id: "a1",
          status: "done", preview: "Ready", ts: 200,
        }),
      }));
    });

    expect(pushToastMock).toHaveBeenCalledWith({
      kind: "info",
      source: "run",
      sourceLabel: "Reply",
      title: "Postman replied",
      body: "Ready",
      preview: "Ready",
      agent_id: "a1",
      thread_id: "t1",
      ttl: 6000,
    });
    expect(icon).toHaveBeenCalledWith("a1");
    expect(showSystemNotificationMock).toHaveBeenCalledWith({
      title: "Postman replied",
      body: "Ready",
      tag: "run:t1",
      icon: "/agents/a1.png",
      data: { agentId: "a1", threadId: "t1", url: "/?agent=a1&thread=t1" },
    });
    unmount();
  });

  it("skips OS notifications when permission is not granted and suppresses silent task firings", () => {
    vi.stubGlobal("EventSource", FakeEventSource);
    class DeniedNotification {
      static permission = "denied" as NotificationPermission;
    }
    vi.stubGlobal("Notification", DeniedNotification);
    renderHook(() => useEventNotifications({
      shouldNotify: () => true,
      resolveAgentName: () => "Agent",
    }));
    const source = eventSources[0]!;

    act(() => {
      source.onmessage?.(new MessageEvent("message", {
        data: JSON.stringify({
          type: "task_completed", task_id: "task-silent", thread_id: "t1", agent_id: "a1",
          status: "done", preview: "", silent: true, ts: Date.now(),
        }),
      }));
      source.onmessage?.(new MessageEvent("message", {
        data: JSON.stringify({
          type: "task_completed", task_id: "task-skipped", thread_id: "t1", agent_id: "a1",
          status: "skipped", preview: "", ts: Date.now() + 1,
        }),
      }));
    });
    expect(pushToastMock).not.toHaveBeenCalled();
    expect(showSystemNotificationMock).not.toHaveBeenCalled();

    act(() => {
      source.onmessage?.(new MessageEvent("message", {
        data: JSON.stringify({
          type: "run_completed", thread_id: "t1", agent_id: "a1",
          status: "done", preview: "Ready", ts: Date.now() + 2,
        }),
      }));
    });
    expect(pushToastMock).toHaveBeenCalledTimes(1);
    expect(showSystemNotificationMock).not.toHaveBeenCalled();
  });

  it("relays service worker focus messages to a window event and cleans up on unmount", () => {
    vi.stubGlobal("EventSource", FakeEventSource);
    const listeners = new Set<(event: MessageEvent) => void>();
    const serviceWorker = {
      addEventListener: vi.fn((type: string, listener: (event: MessageEvent) => void) => {
        if (type === "message") listeners.add(listener);
      }),
      removeEventListener: vi.fn((type: string, listener: (event: MessageEvent) => void) => {
        if (type === "message") listeners.delete(listener);
      }),
    };
    vi.stubGlobal("navigator", { serviceWorker });
    const focused: CustomEvent[] = [];
    const onFocus = (event: Event) => focused.push(event as CustomEvent);
    window.addEventListener("jarela:focus-agent", onFocus);
    const { unmount } = renderHook(() => useEventNotifications({
      shouldNotify: () => false,
      resolveAgentName: () => "Agent",
    }));
    expect(serviceWorker.addEventListener).toHaveBeenCalledWith("message", expect.any(Function));

    act(() => {
      for (const listener of listeners) {
        listener(new MessageEvent("message", { data: { type: "other", agentId: "a0", threadId: null } }));
        listener(new MessageEvent("message", { data: { type: "jarela:focus-agent", agentId: "a1", threadId: "t1" } }));
      }
    });
    expect(focused).toHaveLength(1);
    expect(focused[0]!.detail).toEqual({ agentId: "a1", threadId: "t1" });

    unmount();
    expect(serviceWorker.removeEventListener).toHaveBeenCalledWith("message", expect.any(Function));
    expect(listeners.size).toBe(0);
    act(() => {
      for (const listener of listeners) {
        listener(new MessageEvent("message", { data: { type: "jarela:focus-agent", agentId: "a2", threadId: "t2" } }));
      }
    });
    expect(focused).toHaveLength(1);
    window.removeEventListener("jarela:focus-agent", onFocus);
  });
});

describe("useEventNotifications quiet hours", () => {
  class GrantedNotification {
    static permission = "granted" as NotificationPermission;
  }

  async function renderWithSettings(quietHours: { enabled: boolean; start: string; end: string }) {
    notificationSettingsMock.mockResolvedValue({ quiet_hours: quietHours });
    const utils = renderHook(() => useEventNotifications({
      shouldNotify: () => true,
      resolveAgentName: () => "Agent",
    }));
    // Flush the mounted settings fetch before dispatching events.
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    return utils;
  }

  function dispatchRunCompleted(ts: number) {
    act(() => {
      eventSources[0]?.onmessage?.(new MessageEvent("message", {
        data: JSON.stringify({
          type: "run_completed",
          thread_id: "t1",
          agent_id: "a1",
          status: "done",
          preview: "Ready",
          ts,
        }),
      }));
    });
  }

  it("suppresses OS notifications during quiet hours but keeps the in-app toast", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 0, 15, 23, 0));
    vi.stubGlobal("EventSource", FakeEventSource);
    vi.stubGlobal("Notification", GrantedNotification);

    const { unmount } = await renderWithSettings({ enabled: true, start: "22:00", end: "08:00" });
    dispatchRunCompleted(1000);

    expect(pushToastMock).toHaveBeenCalledWith(expect.objectContaining({
      title: "Agent replied",
      body: "Ready",
    }));
    expect(showSystemNotificationMock).not.toHaveBeenCalled();
    unmount();
  });

  it("shows the OS notification outside quiet hours", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 0, 15, 12, 0));
    vi.stubGlobal("EventSource", FakeEventSource);
    vi.stubGlobal("Notification", GrantedNotification);

    const { unmount } = await renderWithSettings({ enabled: true, start: "22:00", end: "08:00" });
    dispatchRunCompleted(1000);

    expect(pushToastMock).toHaveBeenCalledTimes(1);
    expect(showSystemNotificationMock).toHaveBeenCalledTimes(1);
    unmount();
  });

  it("applies a saved settings change dispatched by the Settings panel", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 0, 15, 23, 0));
    vi.stubGlobal("EventSource", FakeEventSource);
    vi.stubGlobal("Notification", GrantedNotification);

    const { unmount } = await renderWithSettings({ enabled: false, start: "22:00", end: "08:00" });
    act(() => {
      window.dispatchEvent(new CustomEvent("jarela:notification-settings-changed", {
        detail: { quiet_hours: { enabled: true, start: "22:00", end: "08:00" } },
      }));
    });
    dispatchRunCompleted(1000);

    expect(pushToastMock).toHaveBeenCalledTimes(1);
    expect(showSystemNotificationMock).not.toHaveBeenCalled();
    unmount();
  });

  it("fails open when notification settings cannot be loaded", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 0, 15, 23, 0));
    vi.stubGlobal("EventSource", FakeEventSource);
    vi.stubGlobal("Notification", GrantedNotification);
    notificationSettingsMock.mockRejectedValue(new Error("settings unavailable"));

    renderHook(() => useEventNotifications({
      shouldNotify: () => true,
      resolveAgentName: () => "Agent",
    }));
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    dispatchRunCompleted(1000);

    expect(pushToastMock).toHaveBeenCalledTimes(1);
    expect(showSystemNotificationMock).toHaveBeenCalledTimes(1);
  });

  it("treats notifications as not quiet until settings resolve", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 0, 15, 23, 0));
    vi.stubGlobal("EventSource", FakeEventSource);
    vi.stubGlobal("Notification", GrantedNotification);
    let resolveSettings!: (value: unknown) => void;
    notificationSettingsMock.mockReturnValue(new Promise((resolve) => {
      resolveSettings = resolve;
    }));

    renderHook(() => useEventNotifications({
      shouldNotify: () => true,
      resolveAgentName: () => "Agent",
    }));
    dispatchRunCompleted(1000);
    expect(showSystemNotificationMock).toHaveBeenCalledTimes(1);

    await act(async () => {
      resolveSettings({ quiet_hours: { enabled: true, start: "22:00", end: "08:00" } });
      await Promise.resolve();
      await Promise.resolve();
    });
    pushToastMock.mockClear();
    showSystemNotificationMock.mockClear();
    dispatchRunCompleted(1001);
    expect(pushToastMock).toHaveBeenCalledTimes(1);
    expect(showSystemNotificationMock).not.toHaveBeenCalled();
  });
});
