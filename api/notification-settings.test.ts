import { describe, expect, it } from "vitest";
import {
  isQuietHours,
  minutesOfDay,
  nextQuietHoursEnd,
  normalizeNotificationSettings,
  normalizeQuietHours,
  notificationSettingsPatchSchema,
  NOTIFICATION_SETTINGS_DEFAULTS,
  QUIET_HOURS_DEFAULTS,
  type QuietHoursSettings,
} from "./notification-settings";

const wrap: QuietHoursSettings = { enabled: true, start: "22:00", end: "08:00" };
const daytime: QuietHoursSettings = { enabled: true, start: "09:00", end: "17:00" };

function local(hour: number, minute: number, day = 15): Date {
  return new Date(2026, 0, day, hour, minute, 0, 0);
}

describe("quiet hours helpers", () => {
  it("defaults to an enabled 22:00-08:00 window", () => {
    expect(NOTIFICATION_SETTINGS_DEFAULTS.quiet_hours).toEqual({ enabled: true, start: "22:00", end: "08:00" });
  });

  it("normalizes invalid fields back to defaults without throwing", () => {
    expect(normalizeQuietHours(null)).toEqual(QUIET_HOURS_DEFAULTS);
    expect(normalizeQuietHours({ enabled: "yes", start: "25:00", end: "7:00" })).toEqual(QUIET_HOURS_DEFAULTS);
    expect(normalizeQuietHours({ enabled: false, start: "21:30", end: "06:15" })).toEqual({
      enabled: false, start: "21:30", end: "06:15",
    });
    expect(normalizeNotificationSettings({ quiet_hours: { start: "23:00" } })).toEqual({
      quiet_hours: { enabled: true, start: "23:00", end: "08:00" },
    });
    expect(normalizeNotificationSettings("garbage")).toEqual(NOTIFICATION_SETTINGS_DEFAULTS);
  });

  it("treats the window as [start, end) and wraps past midnight", () => {
    expect(isQuietHours(wrap, local(21, 59))).toBe(false);
    expect(isQuietHours(wrap, local(22, 0))).toBe(true);
    expect(isQuietHours(wrap, local(23, 59))).toBe(true);
    expect(isQuietHours(wrap, local(0, 0, 16))).toBe(true);
    expect(isQuietHours(wrap, local(7, 59, 16))).toBe(true);
    expect(isQuietHours(wrap, local(8, 0, 16))).toBe(false);
  });

  it("handles same-day windows, disabled state, and equal bounds", () => {
    expect(isQuietHours(daytime, local(8, 59))).toBe(false);
    expect(isQuietHours(daytime, local(9, 0))).toBe(true);
    expect(isQuietHours(daytime, local(16, 59))).toBe(true);
    expect(isQuietHours(daytime, local(17, 0))).toBe(false);
    expect(isQuietHours({ ...wrap, enabled: false }, local(23, 0))).toBe(false);
    expect(isQuietHours({ enabled: true, start: "09:00", end: "09:00" }, local(9, 0))).toBe(false);
  });

  it("returns the next local end instant only while quiet", () => {
    expect(nextQuietHoursEnd(wrap, local(12, 0))).toBeNull();
    const late = nextQuietHoursEnd(wrap, local(23, 30));
    expect(late && [late.getDate(), late.getHours(), late.getMinutes()]).toEqual([16, 8, 0]);
    const early = nextQuietHoursEnd(wrap, local(3, 0, 16));
    expect(early && [early.getDate(), early.getHours(), early.getMinutes()]).toEqual([16, 8, 0]);
    const sameDay = nextQuietHoursEnd(daytime, local(10, 0));
    expect(sameDay && [sameDay.getDate(), sameDay.getHours(), sameDay.getMinutes()]).toEqual([15, 17, 0]);
  });

  it("parses minutes and validates patch bodies strictly", () => {
    expect(minutesOfDay("00:00")).toBe(0);
    expect(minutesOfDay("23:59")).toBe(1439);
    expect(minutesOfDay("24:00")).toBeNull();
    expect(notificationSettingsPatchSchema.safeParse({ quiet_hours: { enabled: false } }).success).toBe(true);
    expect(notificationSettingsPatchSchema.safeParse({ quiet_hours: { start: "9:00" } }).success).toBe(false);
    expect(notificationSettingsPatchSchema.safeParse({ quiet_hours: { bogus: true } }).success).toBe(false);
    expect(notificationSettingsPatchSchema.safeParse({ other: 1 }).success).toBe(false);
  });
});
