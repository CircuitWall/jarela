// @vitest-environment jsdom

import { act, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useEventNotifications } from "@/hooks/useEventNotifications";
import { SERVER_ACTIVITY_UPDATE_EVENT } from "@/api/health";

const pushToastMock = vi.fn();
const showSystemNotificationMock = vi.fn();
const eventSources: FakeEventSource[] = [];

vi.mock("@/lib/ui/toasts", () => ({
  pushToast: (...args: unknown[]) => pushToastMock(...args),
}));

vi.mock("@/hooks/useSystemNotify", () => ({
  showSystemNotification: (...args: unknown[]) => showSystemNotificationMock(...args),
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
  window.localStorage.clear();
});

afterEach(() => {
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
      body: "boom",
    }));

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
