"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { api } from "@/api/client";
import {
  NOTIFICATION_SETTINGS_CHANGED_EVENT,
  type NotificationSettings,
  type NotificationSettingsPatch,
} from "@/api/notification-settings";
import { errorMessage } from "@/lib/utils/error";

export interface NotificationSettingsController {
  settings: NotificationSettings | null;
  loading: boolean;
  busy: boolean;
  error: string | null;
  refresh: () => Promise<void>;
  /** Clears a visible save/load error (e.g. when the user edits the draft). */
  clearError: () => void;
  /** Saves a strict partial patch; returns true when the update succeeded. */
  save: (patch: NotificationSettingsPatch) => Promise<boolean>;
}

// Controller for the Settings → Notifications panel (ADR-0155): loads the
// universal notification settings through the shared API client, saves a
// strict partial patch, and adopts the saved response. Stale responses are
// dropped by request id.
export function useNotificationSettings(): NotificationSettingsController {
  const [settings, setSettings] = useState<NotificationSettings | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const requestId = useRef(0);
  const saving = useRef(false);

  const refresh = useCallback(async () => {
    const id = ++requestId.current;
    setLoading(true);
    setError(null);
    try {
      const next = await api.notifications.settings();
      if (id === requestId.current) setSettings(next);
    } catch (err) {
      if (id === requestId.current) setError(errorMessage(err));
    } finally {
      if (id === requestId.current) setLoading(false);
    }
  }, []);

  useEffect(() => { void refresh(); }, [refresh]);

  const clearError = useCallback(() => { setError(null); }, []);

  const save = useCallback(async (patch: NotificationSettingsPatch): Promise<boolean> => {
    if (saving.current) return false;
    saving.current = true;
    setBusy(true);
    setError(null);
    try {
      const next = await api.notifications.updateSettings(patch);
      requestId.current += 1; // drop any in-flight load that predates this save
      setSettings(next);
      if (typeof window !== "undefined") {
        window.dispatchEvent(new CustomEvent(NOTIFICATION_SETTINGS_CHANGED_EVENT, { detail: next }));
      }
      return true;
    } catch (err) {
      setError(errorMessage(err));
      return false;
    } finally {
      saving.current = false;
      setBusy(false);
    }
  }, []);

  return { settings, loading, busy, error, refresh, clearError, save };
}
