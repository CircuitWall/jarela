// @vitest-environment jsdom

import { act, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { usePushNotifications } from "@/hooks/usePushNotifications";

const pushConfigMock = vi.fn();
const pushSubscribeMock = vi.fn();
const pushUnsubscribeMock = vi.fn();
const showSystemNotificationMock = vi.fn();

vi.mock("@/api/client", () => ({
  api: {
    push: {
      config: (...args: unknown[]) => pushConfigMock(...args),
      subscribe: (...args: unknown[]) => pushSubscribeMock(...args),
      unsubscribe: (...args: unknown[]) => pushUnsubscribeMock(...args),
    },
  },
}));

vi.mock("@/hooks/useSystemNotify", () => ({
  showSystemNotification: (...args: unknown[]) => showSystemNotificationMock(...args),
}));

const DESKTOP_CHROME_UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36";
const IPHONE_SAFARI_UA = "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1";

const SERVER_KEY_BYTES = Uint8Array.from({ length: 65 }, (_, index) => (index * 7 + 3) & 0xff);
const OTHER_KEY_BYTES = Uint8Array.from({ length: 65 }, (_, index) => (index * 7 + 97) & 0xff);

const BASE64_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

function encodeBase64Url(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i += 3) {
    const remaining = bytes.length - i;
    const b0 = bytes[i] ?? 0;
    const b1 = remaining > 1 ? bytes[i + 1] ?? 0 : 0;
    const b2 = remaining > 2 ? bytes[i + 2] ?? 0 : 0;
    const triple = (b0 << 16) | (b1 << 8) | b2;
    out += BASE64_ALPHABET[(triple >> 18) & 63];
    out += BASE64_ALPHABET[(triple >> 12) & 63];
    if (remaining > 1) out += BASE64_ALPHABET[(triple >> 6) & 63];
    if (remaining > 2) out += BASE64_ALPHABET[triple & 63];
  }
  return out;
}

const VAPID_PUBLIC_KEY = encodeBase64Url(SERVER_KEY_BYTES);

function arrayBufferOf(bytes: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(bytes);
  return copy.buffer;
}

interface FakeSubscription {
  endpoint: string;
  options: { applicationServerKey: ArrayBuffer | null };
  getKey: ReturnType<typeof vi.fn>;
  toJSON: ReturnType<typeof vi.fn>;
  unsubscribe: ReturnType<typeof vi.fn>;
}

function makeSubscription(options: {
  endpoint?: string;
  applicationServerKey?: Uint8Array | null;
  p256dh?: Uint8Array;
  auth?: Uint8Array;
} = {}): FakeSubscription {
  const p256dh = options.p256dh ?? Uint8Array.from([10, 20, 30, 40]);
  const auth = options.auth ?? Uint8Array.from([1, 2, 3, 4, 5]);
  const endpoint = options.endpoint ?? "https://push.example/sub-a";
  const key = options.applicationServerKey === undefined ? SERVER_KEY_BYTES : options.applicationServerKey;
  return {
    endpoint,
    options: { applicationServerKey: key ? arrayBufferOf(key) : null },
    getKey: vi.fn((name: string) => {
      if (name === "p256dh") return arrayBufferOf(p256dh);
      if (name === "auth") return arrayBufferOf(auth);
      return null;
    }),
    toJSON: vi.fn(() => ({
      endpoint,
      keys: { p256dh: encodeBase64Url(p256dh), auth: encodeBase64Url(auth) },
    })),
    unsubscribe: vi.fn().mockResolvedValue(true),
  };
}

function makeRegistration(existing: FakeSubscription | null, next: FakeSubscription) {
  const getSubscription = vi.fn().mockResolvedValue(existing);
  const subscribe = vi.fn().mockResolvedValue(next);
  const showNotification = vi.fn().mockResolvedValue(undefined);
  const registration = {
    pushManager: { getSubscription, subscribe },
    showNotification,
  } as unknown as ServiceWorkerRegistration;
  return { registration, getSubscription, subscribe, showNotification };
}

function makeServiceWorker(
  registration: ServiceWorkerRegistration | null | undefined,
  ready: Promise<ServiceWorkerRegistration | undefined> = Promise.resolve(registration ?? undefined),
) {
  return {
    getRegistration: vi.fn().mockResolvedValue(registration ?? undefined),
    ready,
  };
}

function installNavigator(overrides: Record<string, unknown> = {}) {
  const fake = {
    userAgent: DESKTOP_CHROME_UA,
    maxTouchPoints: 0,
    platform: "Win32",
    ...overrides,
  };
  vi.stubGlobal("navigator", fake);
  return fake;
}

function installNotification(initial: NotificationPermission, result: NotificationPermission) {
  const requestPermission = vi.fn(async () => {
    FakeNotification.permission = result;
    return result;
  });
  class FakeNotification {
    static permission: NotificationPermission = initial;
    static requestPermission = requestPermission;
    constructor(_title?: string, _options?: NotificationOptions) {}
  }
  vi.stubGlobal("Notification", FakeNotification);
  return { ctor: FakeNotification, requestPermission };
}

function stubPushManager() {
  vi.stubGlobal("PushManager", class FakePushManager {});
}

function stubMatchMedia(standalone: boolean) {
  vi.stubGlobal("matchMedia", vi.fn((query: string) => ({
    matches: query.includes("standalone") ? standalone : false,
    media: query,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  })));
}

interface BackgroundOptions {
  notification?: NotificationPermission;
  requestResult?: NotificationPermission;
  existing?: FakeSubscription | null;
  nextSubscription?: FakeSubscription;
  publicKey?: string;
  userAgent?: string;
  navigatorOverrides?: Record<string, unknown>;
  registerResult?: "found" | "ready";
}

function setupBackground(options: BackgroundOptions = {}) {
  const next = options.nextSubscription ?? makeSubscription();
  const reg = makeRegistration(options.existing ?? null, next);
  const sw = options.registerResult === "ready"
    ? makeServiceWorker(undefined, Promise.resolve(reg.registration))
    : makeServiceWorker(reg.registration);
  const navigator = installNavigator({
    userAgent: options.userAgent ?? DESKTOP_CHROME_UA,
    ...options.navigatorOverrides,
    serviceWorker: sw,
  });
  stubPushManager();
  const notification = installNotification(options.notification ?? "default", options.requestResult ?? "granted");
  pushConfigMock.mockResolvedValue({ public_key: options.publicKey ?? VAPID_PUBLIC_KEY, subscription_count: 0 });
  pushSubscribeMock.mockResolvedValue({ id: "sub-row-1", created: true });
  showSystemNotificationMock.mockResolvedValue(true);
  return { ...reg, sw, navigator, notification, next };
}

beforeEach(() => {
  pushConfigMock.mockReset();
  pushSubscribeMock.mockReset();
  pushUnsubscribeMock.mockReset();
  showSystemNotificationMock.mockReset();
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("usePushNotifications", () => {
  it("exposes the unified contract and reports unsupported browsers", async () => {
    vi.stubGlobal("Notification", undefined);
    installNavigator();
    const { result, rerender, unmount } = renderHook(() => usePushNotifications());

    expect(result.current.state).toEqual({
      permission: "unsupported",
      backgroundSupported: false,
      subscribed: false,
      requiresInstall: false,
      busy: false,
      error: null,
    });
    expect(result.current.permission).toBe(result.current.state.permission);
    expect(result.current.backgroundSupported).toBe(result.current.state.backgroundSupported);
    expect(result.current.subscribed).toBe(result.current.state.subscribed);
    expect(result.current.requiresInstall).toBe(result.current.state.requiresInstall);
    expect(result.current.busy).toBe(result.current.state.busy);
    expect(result.current.error).toBe(result.current.state.error);
    expect(result.current.enable).toBe(result.current.commands.enable);
    expect(result.current.refresh).toBe(result.current.commands.refresh);

    const enable = result.current.commands.enable;
    const refresh = result.current.commands.refresh;
    rerender();
    expect(result.current.commands.enable).toBe(enable);
    expect(result.current.commands.refresh).toBe(refresh);

    await act(async () => {
      await result.current.commands.enable();
    });
    expect(result.current.error).toContain("not supported");
    expect(result.current.busy).toBe(false);
    unmount();
  });

  it("enables notifications, shows confirmation, subscribes, and upserts the subscription", async () => {
    const longUa = `${DESKTOP_CHROME_UA} ${"x".repeat(600)}`;
    const next = makeSubscription({
      endpoint: "https://push.example/new",
      p256dh: Uint8Array.from([1, 2, 3]),
      auth: Uint8Array.from([4, 5, 6]),
    });
    const setup = setupBackground({ nextSubscription: next, userAgent: longUa });
    const { result, unmount } = renderHook(() => usePushNotifications());
    expect(result.current.permission).toBe("default");
    expect(result.current.backgroundSupported).toBe(true);

    await act(async () => {
      await result.current.commands.enable();
    });

    expect(setup.notification.requestPermission).toHaveBeenCalledTimes(1);
    expect(showSystemNotificationMock).toHaveBeenCalledWith({
      title: "Jarela notifications enabled",
      body: "You'll see a ping when an agent finishes a turn while you're away.",
      tag: "jarela-enable",
      icon: "/icon-192.png",
      data: { agentId: null, threadId: null, url: "/" },
    });
    expect(pushConfigMock).toHaveBeenCalledTimes(1);
    expect(setup.getSubscription).toHaveBeenCalledTimes(1);
    expect(setup.subscribe).toHaveBeenCalledTimes(1);
    const subscribeOptions = setup.subscribe.mock.calls[0][0] as PushSubscriptionOptionsInit;
    expect(subscribeOptions.userVisibleOnly).toBe(true);
    expect(Array.from(subscribeOptions.applicationServerKey as Uint8Array)).toEqual(Array.from(SERVER_KEY_BYTES));
    expect(pushSubscribeMock).toHaveBeenCalledWith({
      endpoint: "https://push.example/new",
      keys: {
        p256dh: encodeBase64Url(Uint8Array.from([1, 2, 3])),
        auth: encodeBase64Url(Uint8Array.from([4, 5, 6])),
      },
      user_agent: longUa.slice(0, 300),
    });
    const subscribePayload = pushSubscribeMock.mock.calls[0][0] as { user_agent?: string };
    expect(subscribePayload.user_agent).toHaveLength(300);
    expect(result.current.state).toMatchObject({
      permission: "granted",
      subscribed: true,
      busy: false,
      error: null,
    });
    unmount();
  });

  it("reuses a matching existing subscription and still upserts it to the server", async () => {
    const existing = makeSubscription({
      endpoint: "https://push.example/existing",
      applicationServerKey: SERVER_KEY_BYTES,
      p256dh: Uint8Array.from([9, 8]),
      auth: Uint8Array.from([7, 6]),
    });
    const setup = setupBackground({ existing });
    const { result, unmount } = renderHook(() => usePushNotifications());

    await act(async () => {
      await result.current.commands.enable();
    });

    expect(existing.unsubscribe).not.toHaveBeenCalled();
    expect(setup.subscribe).not.toHaveBeenCalled();
    expect(pushSubscribeMock).toHaveBeenCalledWith({
      endpoint: "https://push.example/existing",
      keys: {
        p256dh: encodeBase64Url(Uint8Array.from([9, 8])),
        auth: encodeBase64Url(Uint8Array.from([7, 6])),
      },
      user_agent: DESKTOP_CHROME_UA,
    });
    expect(result.current.subscribed).toBe(true);
    unmount();
  });

  it("unsubscribes and resubscribes when the server public key changes", async () => {
    const existing = makeSubscription({
      endpoint: "https://push.example/old",
      applicationServerKey: OTHER_KEY_BYTES,
    });
    const replacement = makeSubscription({
      endpoint: "https://push.example/new",
      applicationServerKey: SERVER_KEY_BYTES,
    });
    const setup = setupBackground({ existing, nextSubscription: replacement });
    const { result, unmount } = renderHook(() => usePushNotifications());

    await act(async () => {
      await result.current.commands.enable();
    });

    expect(existing.unsubscribe).toHaveBeenCalledTimes(1);
    expect(setup.subscribe).toHaveBeenCalledTimes(1);
    const subscribeOptions = setup.subscribe.mock.calls[0][0] as PushSubscriptionOptionsInit;
    expect(Array.from(subscribeOptions.applicationServerKey as Uint8Array)).toEqual(Array.from(SERVER_KEY_BYTES));
    expect(pushSubscribeMock).toHaveBeenCalledWith(expect.objectContaining({
      endpoint: "https://push.example/new",
    }));
    expect(result.current.subscribed).toBe(true);
    unmount();
  });

  it("waits for a bounded navigator.serviceWorker.ready when no registration is available yet", async () => {
    const setup = setupBackground({ registerResult: "ready", nextSubscription: makeSubscription() });
    const { result, unmount } = renderHook(() => usePushNotifications());

    await act(async () => {
      await result.current.commands.enable();
    });

    expect(setup.sw.getRegistration).toHaveBeenCalledTimes(1);
    expect(pushConfigMock).toHaveBeenCalledTimes(1);
    expect(pushSubscribeMock).toHaveBeenCalledTimes(1);
    expect(result.current.subscribed).toBe(true);
    expect(result.current.busy).toBe(false);
    unmount();
  });

  it("reports denied permission without confirming or subscribing", async () => {
    const setup = setupBackground({ requestResult: "denied" });
    const { result, unmount } = renderHook(() => usePushNotifications());

    await act(async () => {
      await result.current.commands.enable();
    });

    expect(setup.notification.requestPermission).toHaveBeenCalledTimes(1);
    expect(showSystemNotificationMock).not.toHaveBeenCalled();
    expect(pushConfigMock).not.toHaveBeenCalled();
    expect(pushSubscribeMock).not.toHaveBeenCalled();
    expect(result.current.state).toMatchObject({
      permission: "denied",
      subscribed: false,
      busy: false,
      error: null,
    });
    unmount();
  });

  it("surfaces subscription failures as visible errors without throwing", async () => {
    const setup = setupBackground();
    pushConfigMock.mockRejectedValue(new Error("Push config failed"));
    const { result, unmount } = renderHook(() => usePushNotifications());

    await act(async () => {
      await result.current.commands.enable();
    });

    expect(showSystemNotificationMock).toHaveBeenCalledTimes(1);
    expect(result.current.state).toMatchObject({
      permission: "granted",
      subscribed: false,
      busy: false,
      error: "Push config failed",
    });
    expect(setup.subscribe).not.toHaveBeenCalled();
    unmount();
  });

  it("surfaces permission request failures without throwing", async () => {
    const setup = setupBackground();
    setup.notification.requestPermission.mockRejectedValue(new Error("permission request blocked"));
    const { result, unmount } = renderHook(() => usePushNotifications());

    await act(async () => {
      await result.current.commands.enable();
    });

    expect(showSystemNotificationMock).not.toHaveBeenCalled();
    expect(result.current.state).toMatchObject({
      permission: "default",
      subscribed: false,
      busy: false,
      error: "permission request blocked",
    });
    unmount();
  });

  it("still shows the confirmation when background push is unsupported", async () => {
    installNavigator();
    const notification = installNotification("default", "granted");
    showSystemNotificationMock.mockResolvedValue(true);
    const { result, unmount } = renderHook(() => usePushNotifications());
    expect(result.current.backgroundSupported).toBe(false);

    await act(async () => {
      await result.current.commands.enable();
    });

    expect(notification.requestPermission).toHaveBeenCalledTimes(1);
    expect(showSystemNotificationMock).toHaveBeenCalledTimes(1);
    expect(pushConfigMock).not.toHaveBeenCalled();
    expect(pushSubscribeMock).not.toHaveBeenCalled();
    expect(result.current.state).toMatchObject({
      permission: "granted",
      backgroundSupported: false,
      subscribed: false,
      busy: false,
      error: null,
    });
    unmount();
  });

  it("requires Home Screen installation on iOS Safari outside standalone mode", async () => {
    stubMatchMedia(false);
    const setup = setupBackground({
      navigatorOverrides: { userAgent: IPHONE_SAFARI_UA, maxTouchPoints: 5, platform: "iPhone" },
    });
    const { result, unmount } = renderHook(() => usePushNotifications());
    expect(result.current.requiresInstall).toBe(true);

    await act(async () => {
      await result.current.commands.enable();
    });

    expect(setup.notification.requestPermission).not.toHaveBeenCalled();
    expect(showSystemNotificationMock).not.toHaveBeenCalled();
    expect(pushConfigMock).not.toHaveBeenCalled();
    expect(result.current.error).toContain("Home Screen");
    expect(result.current.busy).toBe(false);
    unmount();
  });

  it("does not require installation when iOS Safari is standalone", () => {
    stubMatchMedia(true);
    setupBackground({
      navigatorOverrides: { userAgent: IPHONE_SAFARI_UA, maxTouchPoints: 5, platform: "iPhone" },
    });
    const { result, unmount } = renderHook(() => usePushNotifications());
    expect(result.current.requiresInstall).toBe(false);
    unmount();
  });

  it("refresh re-reads permission and syncs an existing grant without prompting", async () => {
    const setup = setupBackground({ notification: "default" });
    const { result, unmount } = renderHook(() => usePushNotifications());
    expect(result.current.permission).toBe("default");

    setup.notification.ctor.permission = "granted";
    await act(async () => {
      await result.current.commands.refresh();
    });

    expect(setup.notification.requestPermission).not.toHaveBeenCalled();
    expect(pushConfigMock).toHaveBeenCalledTimes(1);
    expect(pushSubscribeMock).toHaveBeenCalledTimes(1);
    expect(result.current.state).toMatchObject({
      permission: "granted",
      subscribed: true,
      busy: false,
      error: null,
    });
    unmount();
  });

  it("refresh does not prompt or subscribe while permission is not granted", async () => {
    const setup = setupBackground({ notification: "default" });
    const { result, unmount } = renderHook(() => usePushNotifications());

    await act(async () => {
      await result.current.commands.refresh();
    });

    expect(setup.notification.requestPermission).not.toHaveBeenCalled();
    expect(pushConfigMock).not.toHaveBeenCalled();
    expect(pushSubscribeMock).not.toHaveBeenCalled();
    expect(result.current.permission).toBe("default");
    expect(result.current.subscribed).toBe(false);
    unmount();
  });

  it("updates permission on focus and visibilitychange and removes listeners on unmount", async () => {
    const setup = setupBackground({ notification: "default" });
    const { result, unmount } = renderHook(() => usePushNotifications());
    expect(result.current.permission).toBe("default");

    setup.notification.ctor.permission = "denied";
    act(() => {
      window.dispatchEvent(new Event("focus"));
    });
    await waitFor(() => expect(result.current.permission).toBe("denied"));
    expect(pushConfigMock).not.toHaveBeenCalled();

    setup.notification.ctor.permission = "granted";
    act(() => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    await waitFor(() => expect(result.current.subscribed).toBe(true));
    expect(pushConfigMock).toHaveBeenCalledTimes(1);

    unmount();
    pushConfigMock.mockClear();
    setup.notification.ctor.permission = "default";
    act(() => {
      window.dispatchEvent(new Event("focus"));
      document.dispatchEvent(new Event("visibilitychange"));
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(pushConfigMock).not.toHaveBeenCalled();
  });

  it("drops late permission results and skips side effects after unmount", async () => {
    let resolvePermission: (value: NotificationPermission) => void = () => {};
    const setup = setupBackground();
    setup.notification.requestPermission.mockImplementation(() => new Promise((resolve) => {
      resolvePermission = resolve;
    }));
    const { result, unmount } = renderHook(() => usePushNotifications());

    let pending: Promise<void> | undefined;
    act(() => {
      pending = result.current.commands.enable();
    });
    await waitFor(() => expect(result.current.busy).toBe(true));
    unmount();

    resolvePermission("granted");
    await act(async () => {
      await pending;
    });
    expect(showSystemNotificationMock).not.toHaveBeenCalled();
    expect(pushConfigMock).not.toHaveBeenCalled();
    expect(setup.notification.requestPermission).toHaveBeenCalledTimes(1);
  });
});
