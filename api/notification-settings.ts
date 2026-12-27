import { z } from "zod";

// Universal notification preferences (ADR-0155). Shared by the server stores,
// the Web Push sender, the page notification hook, and follow-up scheduling so
// "quiet hours" means the same window everywhere. Browser-safe: no node imports.

export interface QuietHoursSettings {
  enabled: boolean;
  /** Local HH:MM (24h). */
  start: string;
  /** Local HH:MM (24h); wraps past midnight when end < start. */
  end: string;
}

export interface NotificationSettings {
  quiet_hours: QuietHoursSettings;
}

export interface NotificationSettingsPatch {
  quiet_hours?: Partial<QuietHoursSettings>;
}

export const QUIET_HOURS_DEFAULTS: QuietHoursSettings = {
  enabled: true,
  start: "22:00",
  end: "08:00",
};

export const NOTIFICATION_SETTINGS_DEFAULTS: NotificationSettings = {
  quiet_hours: QUIET_HOURS_DEFAULTS,
};

/** Browser event dispatched after universal notification settings are saved. */
export const NOTIFICATION_SETTINGS_CHANGED_EVENT = "jarela:notification-settings-changed";

const HHMM_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;

export const quietHoursTimeSchema = z.string().regex(HHMM_RE, "Expected HH:MM (24h)");

export const quietHoursSettingsSchema = z.object({
  enabled: z.boolean(),
  start: quietHoursTimeSchema,
  end: quietHoursTimeSchema,
});

export const quietHoursPatchSchema = z.object({
  enabled: z.boolean().optional(),
  start: quietHoursTimeSchema.optional(),
  end: quietHoursTimeSchema.optional(),
}).strict();

export const notificationSettingsSchema = z.object({
  quiet_hours: quietHoursSettingsSchema,
});

export const notificationSettingsPatchSchema = z.object({
  quiet_hours: quietHoursPatchSchema.optional(),
}).strict();

export type NotificationSettingsPatchInput = z.infer<typeof notificationSettingsPatchSchema>;

export function isValidQuietTime(value: unknown): value is string {
  return typeof value === "string" && HHMM_RE.test(value);
}

/** Minutes since local midnight for an HH:MM string, or null when malformed. */
export function minutesOfDay(hhmm: string): number | null {
  const match = HHMM_RE.exec(hhmm);
  if (!match) return null;
  return Number(match[1]) * 60 + Number(match[2]);
}

export function normalizeQuietHours(input: unknown): QuietHoursSettings {
  const record = input && typeof input === "object" && !Array.isArray(input)
    ? input as Record<string, unknown>
    : {};
  return {
    enabled: typeof record.enabled === "boolean" ? record.enabled : QUIET_HOURS_DEFAULTS.enabled,
    start: isValidQuietTime(record.start) ? record.start : QUIET_HOURS_DEFAULTS.start,
    end: isValidQuietTime(record.end) ? record.end : QUIET_HOURS_DEFAULTS.end,
  };
}

export function normalizeNotificationSettings(input: unknown): NotificationSettings {
  const record = input && typeof input === "object" && !Array.isArray(input)
    ? input as Record<string, unknown>
    : {};
  return { quiet_hours: normalizeQuietHours(record.quiet_hours) };
}

/**
 * True when `at` (evaluated on the runtime's local clock) falls inside the
 * enabled quiet-hours window. Equal start/end is an empty window (never quiet).
 */
export function isQuietHours(settings: QuietHoursSettings, at: Date): boolean {
  if (!settings.enabled) return false;
  const start = minutesOfDay(settings.start);
  const end = minutesOfDay(settings.end);
  if (start === null || end === null || start === end) return false;
  const minutes = at.getHours() * 60 + at.getMinutes();
  return start < end
    ? minutes >= start && minutes < end
    : minutes >= start || minutes < end;
}

/**
 * The next local instant quiet hours end, or null when `at` is not quiet.
 * A same-day window ends today while still ahead; a window crossing midnight
 * ends on the following morning.
 */
export function nextQuietHoursEnd(settings: QuietHoursSettings, at: Date): Date | null {
  if (!isQuietHours(settings, at)) return null;
  const end = minutesOfDay(settings.end);
  if (end === null) return null;
  const endAt = new Date(at.getTime());
  endAt.setHours(Math.floor(end / 60), end % 60, 0, 0);
  if (endAt.getTime() <= at.getTime()) endAt.setDate(endAt.getDate() + 1);
  return endAt;
}
