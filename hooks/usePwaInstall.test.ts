// @vitest-environment jsdom

import { act, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { usePwaInstall } from "@/hooks/usePwaInstall";

const IPHONE_SAFARI_UA = "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1";
const IPAD_SAFARI_UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Safari/605.1.15";
const ANDROID_CHROME_UA = "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Mobile Safari/537.36";
const DESKTOP_CHROME_UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36";
const DESKTOP_EDGE_UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36 Edg/126.0.0.0";

interface FakePromptEvent extends Event {
  prompt: ReturnType<typeof vi.fn>;
  userChoice: Promise<{ outcome: "accepted" | "dismissed"; platform: string }>;
}

type MediaKey = "standalone" | "fullscreen" | "minimal-ui" | "default";
type MediaListener = (event: { matches: boolean; media: string }) => void;

function stubNavigator(overrides: Record<string, unknown> = {}) {
  const fake = {
    userAgent: DESKTOP_CHROME_UA,
    maxTouchPoints: 0,
    platform: "Win32",
    ...overrides,
  };
  vi.stubGlobal("navigator", fake);
  return fake;
}

function installMatchMedia(initial: Partial<Record<MediaKey, boolean>> = {}) {
  const state: Record<MediaKey, boolean> = {
    standalone: false,
    fullscreen: false,
    "minimal-ui": false,
    default: false,
    ...initial,
  };
  const listeners = new Map<MediaKey, Set<MediaListener>>();
  const keyFor = (query: string): MediaKey => {
    if (query.includes("fullscreen")) return "fullscreen";
    if (query.includes("minimal-ui")) return "minimal-ui";
    if (query.includes("standalone")) return "standalone";
    return "default";
  };
  const matchMedia = vi.fn((query: string) => {
    const key = keyFor(query);
    return {
      get matches() {
        return state[key];
      },
      media: query,
      addEventListener: (type: string, listener: MediaListener) => {
        if (type !== "change") return;
        const set = listeners.get(key) ?? new Set<MediaListener>();
        set.add(listener);
        listeners.set(key, set);
      },
      removeEventListener: (type: string, listener: MediaListener) => {
        if (type !== "change") return;
        listeners.get(key)?.delete(listener);
      },
    };
  });
  vi.stubGlobal("matchMedia", matchMedia);
  return {
    matchMedia,
    listenerCount: (key: MediaKey) => listeners.get(key)?.size ?? 0,
    set: (key: MediaKey, matches: boolean) => {
      state[key] = matches;
      for (const listener of [...(listeners.get(key) ?? [])]) {
        listener({ matches, media: queryFor(key) });
      }
    },
  };
}

function queryFor(key: MediaKey): string {
  if (key === "fullscreen") return "(display-mode: fullscreen)";
  if (key === "minimal-ui") return "(display-mode: minimal-ui)";
  if (key === "standalone") return "(display-mode: standalone)";
  return "(min-width: 0px)";
}

function createPromptEvent(outcome: "accepted" | "dismissed" = "accepted"): FakePromptEvent {
  const event = new Event("beforeinstallprompt", { cancelable: true }) as FakePromptEvent;
  event.prompt = vi.fn().mockResolvedValue(undefined);
  event.userChoice = Promise.resolve({ outcome, platform: "web" });
  return event;
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("usePwaInstall", () => {
  it("exposes unified state and flat fields for the detected platform", () => {
    stubNavigator({ userAgent: IPHONE_SAFARI_UA });
    const { result, unmount } = renderHook(() => usePwaInstall());

    expect(result.current.state).toEqual({
      isStandalone: false,
      installed: false,
      canPrompt: false,
      platform: "ios-safari",
    });
    expect(result.current.platform).toBe(result.current.state.platform);
    expect(result.current.isStandalone).toBe(result.current.state.isStandalone);
    expect(result.current.installed).toBe(result.current.state.installed);
    expect(result.current.canPrompt).toBe(result.current.state.canPrompt);
    expect(result.current.promptInstall).toBe(result.current.commands.promptInstall);
    expect(result.current.state.commands).toBeUndefined();
    unmount();
  });

  it("classifies iPadOS Safari, Chromium desktop, Android, and other browsers", () => {
    const cases: Array<{ overrides: Record<string, unknown>; expected: "chromium" | "ios-safari" | "other" }> = [
      { overrides: { userAgent: IPHONE_SAFARI_UA }, expected: "ios-safari" },
      { overrides: { userAgent: IPAD_SAFARI_UA, maxTouchPoints: 5 }, expected: "ios-safari" },
      { overrides: { userAgent: IPAD_SAFARI_UA, maxTouchPoints: 0 }, expected: "other" },
      { overrides: { userAgent: ANDROID_CHROME_UA }, expected: "other" },
      { overrides: { userAgent: DESKTOP_CHROME_UA }, expected: "chromium" },
      { overrides: { userAgent: DESKTOP_EDGE_UA }, expected: "chromium" },
      {
        overrides: {
          userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Safari/537.36",
          userAgentData: { brands: [{ brand: "Chromium" }, { brand: "Google Chrome" }], mobile: false },
        },
        expected: "chromium",
      },
      {
        overrides: {
          userAgent: "Mozilla/5.0 (X11; Linux x86_64; rv:128.0) Gecko/20100101 Firefox/128.0",
        },
        expected: "other",
      },
      {
        overrides: {
          userAgent: IPHONE_SAFARI_UA.replace("Version/17.0", "CriOS/126.0"),
        },
        expected: "other",
      },
    ];

    for (const { overrides, expected } of cases) {
      stubNavigator(overrides);
      const { result, unmount } = renderHook(() => usePwaInstall());
      expect(result.current.platform).toBe(expected);
      unmount();
    }
  });

  it("detects standalone mode from matchMedia and navigator.standalone, and cleans up media listeners", () => {
    stubNavigator();
    const media = installMatchMedia({ standalone: false, fullscreen: false, default: false });
    const { result, unmount } = renderHook(() => usePwaInstall());

    expect(result.current.isStandalone).toBe(false);
    expect(result.current.installed).toBe(false);
    expect(media.listenerCount("standalone")).toBe(1);
    expect(media.listenerCount("fullscreen")).toBe(1);

    act(() => {
      media.set("standalone", true);
    });
    expect(result.current.isStandalone).toBe(true);
    expect(result.current.installed).toBe(true);

    unmount();
    expect(media.listenerCount("standalone")).toBe(0);
    expect(media.listenerCount("fullscreen")).toBe(0);
  });

  it("honors navigator.standalone on iOS and fullscreen display mode", () => {
    stubNavigator({ userAgent: IPHONE_SAFARI_UA, standalone: true });
    const first = renderHook(() => usePwaInstall());
    expect(first.result.current.isStandalone).toBe(true);
    expect(first.result.current.installed).toBe(true);
    first.unmount();

    stubNavigator();
    installMatchMedia({ standalone: false, fullscreen: true, default: false });
    const second = renderHook(() => usePwaInstall());
    expect(second.result.current.isStandalone).toBe(true);
    second.unmount();
  });

  it("treats minimal-ui (the manifest display_override) as an installed PWA", () => {
    stubNavigator();
    const media = installMatchMedia({ "minimal-ui": true });
    const { result, unmount } = renderHook(() => usePwaInstall());
    expect(result.current.isStandalone).toBe(true);
    expect(result.current.installed).toBe(true);
    expect(result.current.canPrompt).toBe(false);
    expect(media.listenerCount("minimal-ui")).toBe(1);
    unmount();
    expect(media.listenerCount("minimal-ui")).toBe(0);
  });

  it("captures beforeinstallprompt, prevents default, and resolves the accepted outcome once", async () => {
    stubNavigator();
    const { result, unmount } = renderHook(() => usePwaInstall());

    expect(await result.current.promptInstall()).toBe("unavailable");

    const event = createPromptEvent("accepted");
    act(() => {
      window.dispatchEvent(event);
    });
    expect(event.defaultPrevented).toBe(true);
    expect(result.current.canPrompt).toBe(true);

    let outcome: string | undefined;
    await act(async () => {
      outcome = await result.current.commands.promptInstall();
    });
    expect(outcome).toBe("accepted");
    expect(event.prompt).toHaveBeenCalledTimes(1);
    expect(result.current.canPrompt).toBe(false);

    let second: string | undefined;
    await act(async () => {
      second = await result.current.commands.promptInstall();
    });
    expect(second).toBe("unavailable");
    expect(event.prompt).toHaveBeenCalledTimes(1);

    unmount();
  });

  it("returns dismissed and catches prompt failures as unavailable", async () => {
    stubNavigator();
    const { result, unmount } = renderHook(() => usePwaInstall());

    const dismissed = createPromptEvent("dismissed");
    act(() => {
      window.dispatchEvent(dismissed);
    });
    let outcome: string | undefined;
    await act(async () => {
      outcome = await result.current.promptInstall();
    });
    expect(outcome).toBe("dismissed");

    const failing = createPromptEvent("accepted");
    failing.prompt = vi.fn().mockRejectedValue(new Error("prompt blocked"));
    act(() => {
      window.dispatchEvent(failing);
    });
    await act(async () => {
      outcome = await result.current.promptInstall();
    });
    expect(outcome).toBe("unavailable");
    expect(result.current.canPrompt).toBe(false);

    unmount();
  });

  it("marks the app installed on appinstalled and drops the deferred prompt", async () => {
    stubNavigator();
    const { result, unmount } = renderHook(() => usePwaInstall());
    const event = createPromptEvent("accepted");
    act(() => {
      window.dispatchEvent(event);
    });
    expect(result.current.canPrompt).toBe(true);

    act(() => {
      window.dispatchEvent(new Event("appinstalled"));
    });
    expect(result.current.installed).toBe(true);
    expect(result.current.canPrompt).toBe(false);

    let outcome: string | undefined;
    await act(async () => {
      outcome = await result.current.promptInstall();
    });
    expect(outcome).toBe("unavailable");
    unmount();
  });

  it("keeps command identity stable and cleans up window listeners on unmount", () => {
    stubNavigator();
    const removeSpy = vi.spyOn(window, "removeEventListener");
    const { result, rerender, unmount } = renderHook(() => usePwaInstall());
    const promptInstall = result.current.commands.promptInstall;

    rerender();
    expect(result.current.commands.promptInstall).toBe(promptInstall);

    unmount();
    expect(removeSpy).toHaveBeenCalledWith("beforeinstallprompt", expect.any(Function));
    expect(removeSpy).toHaveBeenCalledWith("appinstalled", expect.any(Function));
  });
});
