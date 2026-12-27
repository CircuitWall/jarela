"use client";

import { useEffect, useState } from "react";
import { Bell, Moon } from "lucide-react";
import {
  isValidQuietTime,
  type NotificationSettingsPatch,
  type QuietHoursSettings,
} from "@/api/notification-settings";
import { Button } from "@/components/ui/Button";
import { Checkbox } from "@/components/ui/Checkbox";
import { Field } from "@/components/ui/Field";
import { InlineMessage } from "@/components/ui/InlineMessage";
import { Notice } from "@/components/ui/Notice";
import { PanelHeader } from "@/components/ui/PanelHeader";
import { PanelMessage } from "@/components/ui/PanelMessage";
import { SettingsCard } from "@/components/ui/SettingsCard";
import { TextInput } from "@/components/ui/TextField";
import { useNotificationSettings } from "./useNotificationSettings";

// Strict partial patch carrying only the quiet-hours fields the user changed.
function quietHoursPatch(saved: QuietHoursSettings, draft: QuietHoursSettings): NotificationSettingsPatch | null {
  const quiet_hours: Partial<QuietHoursSettings> = {};
  if (draft.enabled !== saved.enabled) quiet_hours.enabled = draft.enabled;
  if (draft.start !== saved.start) quiet_hours.start = draft.start;
  if (draft.end !== saved.end) quiet_hours.end = draft.end;
  return Object.keys(quiet_hours).length > 0 ? { quiet_hours } : null;
}

// Keyed on the saved values so a server refresh resets the draft, while
// unrelated re-renders never clobber an in-progress edit.
function useQuietHoursDraft(saved: QuietHoursSettings | null) {
  const key = saved ? JSON.stringify(saved) : "";
  const [draft, setDraft] = useState<QuietHoursSettings | null>(null);
  useEffect(() => {
    if (key) setDraft(JSON.parse(key) as QuietHoursSettings);
  }, [key]);
  return { draft: draft ?? saved, setDraft };
}

export function NotificationSettingsPanel() {
  const { settings, loading, busy, error, refresh, clearError, save } = useNotificationSettings();
  const saved = settings?.quiet_hours ?? null;
  const { draft, setDraft } = useQuietHoursDraft(saved);
  const [savedNotice, setSavedNotice] = useState(false);
  const [validationError, setValidationError] = useState<string | null>(null);

  const quiet = saved ? draft : null;
  const changed = saved && quiet ? quietHoursPatch(saved, quiet) !== null : false;

  function edit(next: Partial<QuietHoursSettings>) {
    if (!quiet) return;
    setDraft({ ...quiet, ...next });
    clearError();
    setSavedNotice(false);
    setValidationError(null);
  }

  async function onSave() {
    if (!saved || !quiet || busy) return;
    setSavedNotice(false);
    setValidationError(null);
    if (!isValidQuietTime(quiet.start) || !isValidQuietTime(quiet.end)) {
      setValidationError("Enter quiet hours as HH:MM (24-hour).");
      return;
    }
    const patch = quietHoursPatch(saved, quiet);
    if (!patch) return;
    if (await save(patch)) setSavedNotice(true);
  }

  const header = <PanelHeader icon={<Bell size={14} />} title="Notifications" />;

  if (!settings || !quiet) {
    return (
      <div className="flex flex-col h-full">
        {header}
        <div className="workspace-gutter flex-1 overflow-y-auto no-scrollbar py-4">
          {error ? (
            <Notice tone="error">
              <div className="flex flex-wrap items-center gap-2">
                <span>Couldn&apos;t load notification settings: {error}</span>
                <Button variant="secondary" size="sm" onClick={() => void refresh()} disabled={loading}>
                  Retry
                </Button>
              </div>
            </Notice>
          ) : (
            <PanelMessage>Loading notification settings…</PanelMessage>
          )}
        </div>
      </div>
    );
  }

  return (
    <div className="flex flex-col h-full">
      {header}
      <div className="workspace-gutter flex-1 overflow-y-auto no-scrollbar py-4 space-y-6">
        <SettingsCard
          id="quiet-hours"
          icon={<Moon size={14} />}
          title="Quiet hours"
          description="Quiet hours are one app-wide preference for when Jarela may reach you."
        >
          <p className="text-xs text-fg-muted leading-relaxed">
            Quiet hours apply to system notifications, Web Push, and follow-up scheduling.
            Scheduled tasks and agent runs still run on time; alerts suppressed during quiet
            hours are not queued.
          </p>
          <Checkbox
            checked={quiet.enabled}
            disabled={busy}
            onChange={(event) => edit({ enabled: event.target.checked })}
          >
            Enable quiet hours
          </Checkbox>
          <div className="grid max-w-sm grid-cols-2 gap-3">
            <Field label="Start">
              <TextInput
                type="time"
                value={quiet.start}
                disabled={busy}
                onChange={(event) => edit({ start: event.target.value })}
              />
            </Field>
            <Field label="End">
              <TextInput
                type="time"
                value={quiet.end}
                disabled={busy}
                onChange={(event) => edit({ end: event.target.value })}
              />
            </Field>
          </div>
          <p className="text-[11px] text-fg-faint">
            24-hour local time. A window whose end is earlier than its start wraps past midnight.
          </p>
          {validationError ? (
            <InlineMessage tone="error">{validationError}</InlineMessage>
          ) : error ? (
            <InlineMessage tone="error">Couldn&apos;t save quiet hours: {error}</InlineMessage>
          ) : savedNotice ? (
            <InlineMessage tone="success">Quiet hours saved.</InlineMessage>
          ) : null}
          <div className="flex items-center gap-2">
            <Button
              variant="primary"
              size="sm"
              onClick={() => void onSave()}
              disabled={busy || !changed}
            >
              {busy ? "Saving…" : "Save quiet hours"}
            </Button>
          </div>
        </SettingsCard>
      </div>
    </div>
  );
}
