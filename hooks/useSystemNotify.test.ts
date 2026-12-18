// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from "vitest";
import { showSystemNotification } from "@/hooks/useSystemNotify";

const INPUT = {
  title: "Postman replied",
  body: "Ready",
  tag: "run:thread-1",
  icon: "/agents/a1.png",
  data: { agentId: "a1", threadId: "thread-1", url: "/?agent=a1&thread=thread-1" },
};

interface NotificationLike {
  title: string;
  options: NotificationOptions;
  onclick: (() => void) | null;
  close: ReturnType<typeof vi.fn>;
}

function installNotification(permission: NotificationPermission | undefined, mode: "record" | "throw" = "record") {
  const instances: NotificationLike[] = [];
  const ctor = vi.fn(function NotificationMock(this: NotificationLike, title: string, options: NotificationOptions) {
    if (mode === "throw") throw new Error("construction blocked");
    this.title = title;
    this.options = options;
    this.onclick = null;
    this.close = vi.fn();
    instances.push(this);
  });
  Object.defineProperty(ctor, "permission", { value: permission, configurable: true });
  const requestPermission = vi.fn();
  Object.defineProperty(ctor, "requestPermission", { value: requestPermission, configurable: true });
  vi.stubGlobal("Notification", ctor);
  return { ctor, instances, requestPermission };
}

function installServiceWorker(registration: unknown) {
  const showNotification = vi.fn();
  const registrationObject = registration === null || registration === undefined
    ? registration
    : { showNotification, ...(registration as Record<string, unknown>) };
  const serviceWorker = {
    getRegistration: vi.fn().mockResolvedValue(registrationObject),
  };
  vi.stubGlobal("navigator", { serviceWorker });
  return { serviceWorker, showNotification, registrationObject };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("showSystemNotification", () => {
  it("prefers an existing service worker registration and passes data through", async () => {
    const { showNotification } = installServiceWorker({});
    const { ctor } = installNotification("granted");

    await expect(showSystemNotification(INPUT)).resolves.toBe(true);

    expect(showNotification).toHaveBeenCalledWith(INPUT.title, {
      body: INPUT.body,
      tag: INPUT.tag,
      icon: INPUT.icon,
      data: INPUT.data,
    });
    expect(ctor).not.toHaveBeenCalled();
  });

  it("falls back to the Notification constructor when no registration exists", async () => {
    installServiceWorker(null);
    const { ctor, instances } = installNotification("granted");
    const focusSpy = vi.spyOn(window, "focus").mockImplementation(() => {});
    const focused = vi.fn();
    window.addEventListener("jarela:focus-agent", focused);

    await expect(showSystemNotification(INPUT)).resolves.toBe(true);

    expect(ctor).toHaveBeenCalledWith(INPUT.title, {
      body: INPUT.body,
      tag: INPUT.tag,
      icon: INPUT.icon,
    });
    expect(instances).toHaveLength(1);
    const notification = instances[0]!;
    expect(notification.onclick).toBeTypeOf("function");

    notification.onclick?.();
    expect(focusSpy).toHaveBeenCalledTimes(1);
    expect(focused).toHaveBeenCalledTimes(1);
    expect((focused.mock.calls[0][0] as CustomEvent).detail).toEqual({
      agentId: "a1",
      threadId: "thread-1",
    });
    expect(notification.close).toHaveBeenCalledTimes(1);

    window.removeEventListener("jarela:focus-agent", focused);
  });

  it("falls back when showNotification fails and when no serviceWorker exists", async () => {
    const { showNotification } = installServiceWorker({});
    showNotification.mockRejectedValue(new Error("sw rejected"));
    const { ctor } = installNotification("granted");
    await expect(showSystemNotification(INPUT)).resolves.toBe(true);
    expect(showNotification).toHaveBeenCalledTimes(1);
    expect(ctor).toHaveBeenCalledTimes(1);

    vi.stubGlobal("navigator", {});
    const second = installNotification("granted");
    await expect(showSystemNotification(INPUT)).resolves.toBe(true);
    expect(second.ctor).toHaveBeenCalledTimes(1);
  });

  it("returns false without throwing when no delivery path is available", async () => {
    installServiceWorker(null);
    vi.stubGlobal("Notification", undefined);
    await expect(showSystemNotification(INPUT)).resolves.toBe(false);

    installNotification("default");
    await expect(showSystemNotification(INPUT)).resolves.toBe(false);

    installNotification("granted", "throw");
    await expect(showSystemNotification(INPUT)).resolves.toBe(false);
  });

  it("defaults missing data for the service worker and fallback click", async () => {
    const { showNotification } = installServiceWorker({});
    const { instances } = installNotification("granted");
    const withoutData = { title: "Jarela notifications enabled", body: "Hello", tag: "jarela-enable" };

    await expect(showSystemNotification({
      ...withoutData,
      data: { agentId: null, threadId: null, url: "/" },
    })).resolves.toBe(true);
    expect(showNotification).toHaveBeenCalledWith(withoutData.title, {
      body: withoutData.body,
      tag: withoutData.tag,
      data: { agentId: null, threadId: null, url: "/" },
    });
    expect(instances).toHaveLength(0);
  });
});
