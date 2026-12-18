"use client";
import { useCallback, useEffect, useRef, useState } from "react";
import { unified } from "@/hooks/hookUtils";

export type PwaInstallPlatform = "chromium" | "ios-safari" | "other";
export type PromptInstallOutcome = "accepted" | "dismissed" | "unavailable";

export interface PwaInstallState {
  isStandalone: boolean;
  installed: boolean;
  canPrompt: boolean;
  platform: PwaInstallPlatform;
}

export interface PwaInstallCommands {
  promptInstall(): Promise<PromptInstallOutcome>;
}

interface BeforeInstallPromptEvent extends Event {
  prompt(): Promise<void>;
  userChoice: Promise<{ outcome: "accepted" | "dismissed"; platform: string }>;
}

interface UserAgentDataLike {
  brands?: ReadonlyArray<{ brand?: string }>;
  mobile?: boolean;
}

const INITIAL_STATE: PwaInstallState = {
  isStandalone: false,
  installed: false,
  canPrompt: false,
  platform: "other",
};

// The manifest's display_override prefers minimal-ui, so an installed
// Chromium PWA can run in minimal-ui rather than standalone. Treat every
// installed display mode as standalone so the install row stays hidden.
const STANDALONE_QUERIES = [
  "(display-mode: standalone)",
  "(display-mode: fullscreen)",
  "(display-mode: minimal-ui)",
] as const;

function readUserAgent(): string {
  if (typeof navigator === "undefined" || typeof navigator.userAgent !== "string") return "";
  return navigator.userAgent;
}

function isIosDevice(ua: string): boolean {
  if (/iPhone|iPad|iPod/i.test(ua)) return true;
  if (!/Macintosh/i.test(ua)) return false;
  const touches = typeof navigator !== "undefined" ? navigator.maxTouchPoints ?? 0 : 0;
  return touches > 1;
}

function detectPlatform(): PwaInstallPlatform {
  if (typeof navigator === "undefined") return "other";
  const ua = readUserAgent();
  if (isIosDevice(ua)) {
    const otherIosBrowser = /CriOS|FxiOS|EdgiOS|OPiOS|Chrome|Chromium/i.test(ua);
    return /Safari/i.test(ua) && !otherIosBrowser ? "ios-safari" : "other";
  }
  if (/Android/i.test(ua)) return "other";
  const data = (navigator as Navigator & { userAgentData?: UserAgentDataLike }).userAgentData;
  if (data?.mobile === true) return "other";
  if (data?.brands?.some((entry) => typeof entry?.brand === "string" && /Chromium/i.test(entry.brand))) {
    return "chromium";
  }
  if (/\b(?:Chrome|Chromium|Edg)\/[\d.]+/.test(ua)) return "chromium";
  return "other";
}

function matchMediaMatches(query: string): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return false;
  try {
    return window.matchMedia(query).matches === true;
  } catch {
    return false;
  }
}

function readStandalone(): boolean {
  const displayMode = STANDALONE_QUERIES.some((query) => matchMediaMatches(query));
  const iosStandalone = typeof navigator !== "undefined"
    && (navigator as Navigator & { standalone?: boolean }).standalone === true;
  return displayMode || iosStandalone;
}

export function usePwaInstall() {
  const [state, setState] = useState<PwaInstallState>(INITIAL_STATE);
  const promptRef = useRef<BeforeInstallPromptEvent | null>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    if (typeof window === "undefined") return;
    let active = true;

    const standalone = readStandalone();
    const platform = detectPlatform();
    setState((prev) => ({
      ...prev,
      platform,
      isStandalone: standalone,
      installed: prev.installed || standalone,
      canPrompt: standalone ? false : prev.canPrompt,
    }));

    const updateStandalone = () => {
      if (!active) return;
      const next = readStandalone();
      setState((prev) => ({
        ...prev,
        isStandalone: next,
        installed: prev.installed || next,
        canPrompt: next ? false : prev.canPrompt,
      }));
    };

    const onBeforeInstallPrompt = (event: Event) => {
      if (!active) return;
      const deferred = event as BeforeInstallPromptEvent;
      try {
        deferred.preventDefault();
      } catch {
        /* non-cancelable synthetic event */
      }
      promptRef.current = deferred;
      setState((prev) => ({
        ...prev,
        canPrompt: !prev.isStandalone && !prev.installed,
      }));
    };

    const onInstalled = () => {
      if (!active) return;
      promptRef.current = null;
      setState((prev) => ({
        ...prev,
        installed: true,
        canPrompt: false,
      }));
    };

    const cleanupMedia: Array<() => void> = [];
    if (typeof window.matchMedia === "function") {
      for (const query of STANDALONE_QUERIES) {
        try {
          const media = window.matchMedia(query);
          if (!media) continue;
          if (typeof media.addEventListener === "function") {
            media.addEventListener("change", updateStandalone);
            cleanupMedia.push(() => media.removeEventListener("change", updateStandalone));
          } else if (typeof media.addListener === "function") {
            media.addListener(updateStandalone);
            cleanupMedia.push(() => media.removeListener(updateStandalone));
          }
        } catch {
          /* unsupported media query object */
        }
      }
    }

    window.addEventListener("beforeinstallprompt", onBeforeInstallPrompt);
    window.addEventListener("appinstalled", onInstalled);

    return () => {
      active = false;
      mountedRef.current = false;
      promptRef.current = null;
      window.removeEventListener("beforeinstallprompt", onBeforeInstallPrompt);
      window.removeEventListener("appinstalled", onInstalled);
      for (const cleanup of cleanupMedia) cleanup();
    };
  }, []);

  const promptInstall = useCallback(async (): Promise<PromptInstallOutcome> => {
    const deferred = promptRef.current;
    if (!deferred) return "unavailable";
    promptRef.current = null;
    if (mountedRef.current) {
      setState((prev) => (prev.canPrompt ? { ...prev, canPrompt: false } : prev));
    }
    try {
      await deferred.prompt();
      const choice = await deferred.userChoice;
      return choice?.outcome === "accepted" ? "accepted" : "dismissed";
    } catch {
      return "unavailable";
    }
  }, []);

  return unified(state, { promptInstall });
}
