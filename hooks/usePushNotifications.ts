"use client";
import { useCallback, useEffect, useRef, useState } from "react";
import { unified } from "@/hooks/hookUtils";
import { usePwaInstall } from "@/hooks/usePwaInstall";
import { showSystemNotification } from "@/hooks/useSystemNotify";
import { api } from "@/api/client";
import { getAppIcons, getAppName } from "@/lib/env/app-config";

export type PushPermission = "unsupported" | "default" | "granted" | "denied";

export interface PushNotificationsState {
  permission: PushPermission;
  backgroundSupported: boolean;
  subscribed: boolean;
  requiresInstall: boolean;
  busy: boolean;
  error: string | null;
}

export interface PushNotificationsCommands {
  enable(): Promise<void>;
  refresh(): Promise<void>;
}

interface BaseState {
  permission: PushPermission;
  subscribed: boolean;
  busy: boolean;
  error: string | null;
}

const INITIAL_BASE: BaseState = {
  permission: "unsupported",
  subscribed: false,
  busy: false,
  error: null,
};

// Matches the server-side push_subscriptions validation limit.
const MAX_USER_AGENT_LENGTH = 300;
const SERVICE_WORKER_READY_TIMEOUT_MS = 5000;
const BASE64_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

function readPermission(): PushPermission {
  if (typeof Notification === "undefined") return "unsupported";
  const value = Notification.permission;
  return value === "granted" || value === "denied" ? value : "default";
}

function normalizePermission(value: unknown): PushPermission {
  return value === "granted" || value === "denied" ? value : "default";
}

function isBackgroundSupported(): boolean {
  if (typeof window === "undefined" || typeof navigator === "undefined") return false;
  if (typeof Notification === "undefined") return false;
  return "serviceWorker" in navigator && "PushManager" in window;
}

function errorMessage(error: unknown, fallback: string): string {
  if (error instanceof Error && error.message.trim()) return error.message.trim();
  if (typeof error === "string" && error.trim()) return error.trim();
  return fallback;
}

function decodeBase64Url(value: string): Uint8Array {
  const normalized = value.trim().replace(/-/g, "+").replace(/_/g, "/").replace(/=+$/, "");
  if (!normalized) return new Uint8Array(0);
  if (normalized.length % 4 === 1) throw new Error("Invalid base64url key.");
  const bytes: number[] = [];
  let buffer = 0;
  let bits = 0;
  for (const char of normalized) {
    const index = BASE64_ALPHABET.indexOf(char);
    if (index < 0) throw new Error("Invalid base64url key.");
    buffer = (buffer << 6) | index;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      bytes.push((buffer >> bits) & 0xff);
      buffer &= (1 << bits) - 1;
    }
  }
  return Uint8Array.from(bytes);
}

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

function toUint8Array(value: unknown): Uint8Array | null {
  if (value == null) return null;
  if (ArrayBuffer.isView(value)) {
    const view = value as ArrayBufferView;
    return new Uint8Array(view.buffer, view.byteOffset, view.byteLength);
  }
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (typeof value === "object" && typeof (value as { byteLength?: unknown }).byteLength === "number") {
    try {
      return new Uint8Array(value as ArrayBuffer);
    } catch {
      return null;
    }
  }
  return null;
}

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function matchesServerKey(existingKey: unknown, serverKey: Uint8Array): boolean {
  if (typeof existingKey === "string") {
    try {
      return bytesEqual(decodeBase64Url(existingKey), serverKey);
    } catch {
      return false;
    }
  }
  const bytes = toUint8Array(existingKey);
  return bytes !== null && bytesEqual(bytes, serverKey);
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T | null> {
  return new Promise((resolve) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      resolve(null);
    }, timeoutMs);
    promise.then(
      (value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(value);
      },
      () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(null);
      },
    );
  });
}

async function getPushRegistration(): Promise<ServiceWorkerRegistration> {
  if (typeof navigator === "undefined") throw new Error("Service worker is not available.");
  const container = (navigator as Navigator & { serviceWorker?: ServiceWorkerContainer }).serviceWorker;
  if (!container) throw new Error("Service worker is not available.");
  let registration: ServiceWorkerRegistration | undefined | null = null;
  try {
    if (typeof container.getRegistration === "function") {
      registration = await container.getRegistration();
    }
  } catch {
    registration = null;
  }
  if (registration?.pushManager) return registration;
  if (container.ready && typeof container.ready.then === "function") {
    const ready = await withTimeout(Promise.resolve(container.ready), SERVICE_WORKER_READY_TIMEOUT_MS);
    if (ready?.pushManager) return ready;
  }
  throw new Error("Push service worker is not ready yet.");
}

async function ensureSubscription(serverKey: Uint8Array): Promise<PushSubscription> {
  const registration = await getPushRegistration();
  const pushManager = registration.pushManager;
  if (!pushManager) throw new Error("Push messaging is not supported in this browser.");
  let subscription = await pushManager.getSubscription();
  if (subscription) {
    const existingKey = (subscription.options as PushSubscriptionOptions | undefined)?.applicationServerKey;
    if (!matchesServerKey(existingKey, serverKey)) {
      try {
        await subscription.unsubscribe();
      } catch {
        /* best-effort removal of the stale subscription */
      }
      subscription = null;
    }
  }
  if (!subscription) {
    subscription = await pushManager.subscribe({
      userVisibleOnly: true,
      applicationServerKey: new Uint8Array(serverKey),
    });
  }
  return subscription;
}

function extractSubscriptionKeys(subscription: PushSubscription): { p256dh: string; auth: string } {
  let p256dh = "";
  let auth = "";
  try {
    const getKey = subscription.getKey;
    if (typeof getKey === "function") {
      const p256dhBytes = toUint8Array(getKey.call(subscription, "p256dh"));
      if (p256dhBytes) p256dh = encodeBase64Url(p256dhBytes);
      const authBytes = toUint8Array(getKey.call(subscription, "auth"));
      if (authBytes) auth = encodeBase64Url(authBytes);
    }
  } catch {
    /* fall back to toJSON */
  }
  if ((!p256dh || !auth) && typeof subscription.toJSON === "function") {
    try {
      const json = subscription.toJSON();
      if (!p256dh && typeof json?.keys?.p256dh === "string") p256dh = json.keys.p256dh;
      if (!auth && typeof json?.keys?.auth === "string") auth = json.keys.auth;
    } catch {
      /* ignore malformed JSON */
    }
  }
  if (!p256dh || !auth) throw new Error("Push subscription did not return encryption keys.");
  return { p256dh, auth };
}

function currentUserAgent(): string | undefined {
  if (typeof navigator === "undefined" || typeof navigator.userAgent !== "string") return undefined;
  const ua = navigator.userAgent.trim();
  return ua ? ua.slice(0, MAX_USER_AGENT_LENGTH) : undefined;
}

async function syncPushSubscription(): Promise<void> {
  const config = await api.push.config();
  const publicKey = typeof config?.public_key === "string" ? config.public_key.trim() : "";
  if (!publicKey) throw new Error("Push notifications are not configured on the server.");
  let serverKey: Uint8Array;
  try {
    serverKey = decodeBase64Url(publicKey);
  } catch {
    throw new Error("Push public key is invalid.");
  }
  if (serverKey.length === 0) throw new Error("Push public key is invalid.");
  const subscription = await ensureSubscription(serverKey);
  const endpoint = typeof subscription.endpoint === "string" ? subscription.endpoint : "";
  if (!endpoint) throw new Error("Push subscription is missing an endpoint.");
  const keys = extractSubscriptionKeys(subscription);
  const userAgent = currentUserAgent();
  await api.push.subscribe({
    endpoint,
    keys,
    ...(userAgent ? { user_agent: userAgent } : {}),
  });
}

async function showEnableConfirmation(): Promise<void> {
  await showSystemNotification({
    title: `${getAppName()} notifications enabled`,
    body: "You'll see a ping when an agent finishes a turn while you're away.",
    tag: "jarela-enable",
    icon: getAppIcons().icon192,
    data: { agentId: null, threadId: null, url: "/" },
  });
}

interface PushRuntime {
  mountedRef: { current: boolean };
  enablingRef: { current: boolean };
  busyCountRef: { current: number };
  syncSeqRef: { current: number };
  requiresInstallRef: { current: boolean };
  setBase: (updater: (prev: BaseState) => BaseState) => void;
}

function beginBusy(runtime: PushRuntime): void {
  const { busyCountRef, mountedRef, setBase } = runtime;
  busyCountRef.current += 1;
  if (mountedRef.current) {
    setBase((prev) => (prev.busy ? prev : { ...prev, busy: true }));
  }
}

function endBusy(runtime: PushRuntime): void {
  const { busyCountRef, mountedRef, setBase } = runtime;
  busyCountRef.current = Math.max(0, busyCountRef.current - 1);
  if (busyCountRef.current === 0 && mountedRef.current) {
    setBase((prev) => (prev.busy ? { ...prev, busy: false } : prev));
  }
}

async function enablePushNotifications(runtime: PushRuntime): Promise<void> {
  const { mountedRef, enablingRef, requiresInstallRef, syncSeqRef, setBase } = runtime;
  if (!mountedRef.current) return;
  if (typeof Notification === "undefined") {
    if (mountedRef.current) {
      setBase((prev) => ({
        ...prev,
        permission: "unsupported",
        error: "Notifications are not supported in this browser.",
      }));
    }
    return;
  }
  if (requiresInstallRef.current) {
    if (mountedRef.current) {
      setBase((prev) => ({
        ...prev,
        error: "Add this app to your Home Screen to enable notifications.",
      }));
    }
    return;
  }
  if (enablingRef.current) return;
  enablingRef.current = true;
  beginBusy(runtime);
  if (mountedRef.current) {
    setBase((prev) => ({ ...prev, error: null, permission: readPermission() }));
  }
  try {
    let permission = readPermission();
    if (permission !== "granted") {
      if (typeof Notification.requestPermission !== "function") {
        throw new Error("Notification permission requests are not supported.");
      }
      const result = await Notification.requestPermission();
      if (!mountedRef.current) return;
      permission = normalizePermission(result);
      setBase((prev) => ({
        ...prev,
        permission,
        ...(permission !== "granted" ? { subscribed: false } : {}),
      }));
    }
    if (permission !== "granted" || !mountedRef.current) return;

    await showEnableConfirmation();
    if (!mountedRef.current) return;

    if (isBackgroundSupported()) {
      const seq = ++syncSeqRef.current;
      try {
        await syncPushSubscription();
        if (!mountedRef.current || seq !== syncSeqRef.current) return;
        setBase((prev) => ({ ...prev, subscribed: true, error: null }));
      } catch (error) {
        if (!mountedRef.current || seq !== syncSeqRef.current) return;
        setBase((prev) => ({
          ...prev,
          error: errorMessage(error, "Could not register this device for push notifications."),
        }));
      }
    }
  } catch (error) {
    if (mountedRef.current) {
      setBase((prev) => ({
        ...prev,
        error: errorMessage(error, "Could not enable notifications."),
      }));
    }
  } finally {
    enablingRef.current = false;
    endBusy(runtime);
  }
}

async function refreshPushNotifications(runtime: PushRuntime): Promise<void> {
  const { mountedRef, requiresInstallRef, syncSeqRef, setBase } = runtime;
  const permission = readPermission();
  if (!mountedRef.current) return;
  if (permission !== "granted") {
    setBase((prev) => ({ ...prev, permission, subscribed: false }));
    return;
  }
  setBase((prev) => ({ ...prev, permission }));
  if (!isBackgroundSupported() || requiresInstallRef.current) return;

  const seq = ++syncSeqRef.current;
  beginBusy(runtime);
  try {
    await syncPushSubscription();
    if (!mountedRef.current || seq !== syncSeqRef.current) return;
    setBase((prev) => ({ ...prev, subscribed: true, error: null }));
  } catch (error) {
    if (!mountedRef.current || seq !== syncSeqRef.current) return;
    setBase((prev) => ({
      ...prev,
      error: errorMessage(error, "Could not refresh push notifications."),
    }));
  } finally {
    endBusy(runtime);
  }
}

/**
 * Notification permission, Service Worker push subscription lifecycle, and
 * visible error reporting for the Preferences notification status row.
 */
export function usePushNotifications() {
  const pwa = usePwaInstall();
  const requiresInstall = pwa.platform === "ios-safari" && !pwa.isStandalone;
  const backgroundSupported = isBackgroundSupported();

  const [base, setBase] = useState<BaseState>(INITIAL_BASE);
  const mountedRef = useRef(true);
  const enablingRef = useRef(false);
  const busyCountRef = useRef(0);
  const syncSeqRef = useRef(0);
  const requiresInstallRef = useRef(requiresInstall);
  requiresInstallRef.current = requiresInstall;
  const [runtime] = useState<PushRuntime>(() => ({
    mountedRef,
    enablingRef,
    busyCountRef,
    syncSeqRef,
    requiresInstallRef,
    setBase,
  }));

  useEffect(() => {
    mountedRef.current = true;
    const permission = readPermission();
    setBase((prev) => (prev.permission === permission ? prev : { ...prev, permission }));
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const enable = useCallback(() => enablePushNotifications(runtime), [runtime]);
  const refresh = useCallback(() => refreshPushNotifications(runtime), [runtime]);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const onFocus = () => {
      void refresh();
    };
    const onVisibility = () => {
      if (typeof document === "undefined" || document.visibilityState === "visible") {
        void refresh();
      }
    };
    window.addEventListener("focus", onFocus);
    if (typeof document !== "undefined") document.addEventListener("visibilitychange", onVisibility);
    return () => {
      window.removeEventListener("focus", onFocus);
      if (typeof document !== "undefined") document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [refresh]);

  const state: PushNotificationsState = {
    permission: base.permission,
    backgroundSupported,
    subscribed: base.subscribed,
    requiresInstall,
    busy: base.busy,
    error: base.error,
  };

  return unified(state, { enable, refresh });
}
