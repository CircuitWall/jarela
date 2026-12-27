// @vitest-environment jsdom
import { act, renderHook, waitFor } from "@testing-library/react";
import { beforeEach, expect, it, vi } from "vitest";
import type { NotificationSettings } from "@/api/notification-settings";
import { useNotificationSettings } from "./useNotificationSettings";

const mocks = vi.hoisted(() => ({
  settings: vi.fn(),
  updateSettings: vi.fn(),
}));

vi.mock("@/api/client", () => ({
  api: { notifications: { settings: mocks.settings, updateSettings: mocks.updateSettings } },
}));

const INITIAL: NotificationSettings = {
  quiet_hours: { enabled: true, start: "22:00", end: "08:00" },
};

beforeEach(() => {
  mocks.settings.mockReset();
  mocks.updateSettings.mockReset();
});

it("loads notification settings on mount", async () => {
  mocks.settings.mockResolvedValue(INITIAL);
  const { result } = renderHook(() => useNotificationSettings());

  expect(result.current.loading).toBe(true);
  expect(result.current.settings).toBeNull();

  await waitFor(() => expect(result.current.loading).toBe(false));
  expect(result.current.settings).toEqual(INITIAL);
  expect(result.current.error).toBeNull();
  expect(mocks.settings).toHaveBeenCalledTimes(1);
});

it("surfaces an initial load error", async () => {
  mocks.settings.mockRejectedValue(new Error("settings unavailable"));
  const { result } = renderHook(() => useNotificationSettings());

  await waitFor(() => expect(result.current.loading).toBe(false));
  expect(result.current.error).toBe("settings unavailable");
  expect(result.current.settings).toBeNull();
});

it("saves a strict partial patch, updates settings, and adopts the saved response", async () => {
  const next: NotificationSettings = {
    quiet_hours: { enabled: false, start: "21:30", end: "08:00" },
  };
  mocks.settings.mockResolvedValueOnce(INITIAL);
  let releaseUpdate!: () => void;
  const gate = new Promise<void>((resolve) => { releaseUpdate = resolve; });
  mocks.updateSettings.mockImplementation(async () => {
    await gate;
    return next;
  });

  const { result } = renderHook(() => useNotificationSettings());
  await waitFor(() => expect(result.current.loading).toBe(false));

  const patch = { quiet_hours: { enabled: false, start: "21:30" } };
  let saving!: Promise<boolean>;
  act(() => { saving = result.current.save(patch); });
  await waitFor(() => expect(result.current.busy).toBe(true));
  expect(mocks.updateSettings).toHaveBeenCalledWith(patch);

  await act(async () => { releaseUpdate(); });
  await expect(saving).resolves.toBe(true);
  await waitFor(() => expect(result.current.busy).toBe(false));
  expect(result.current.settings).toEqual(next);
  expect(mocks.settings).toHaveBeenCalledTimes(1);
  expect(result.current.error).toBeNull();
});

it("clears a visible error on request", async () => {
  mocks.settings.mockResolvedValue(INITIAL);
  mocks.updateSettings.mockRejectedValue(new Error("invalid quiet hours"));

  const { result } = renderHook(() => useNotificationSettings());
  await waitFor(() => expect(result.current.loading).toBe(false));
  await act(async () => { await result.current.save({ quiet_hours: { start: "25:00" } }); });
  expect(result.current.error).toBe("invalid quiet hours");

  act(() => { result.current.clearError(); });
  expect(result.current.error).toBeNull();
});

it("surfaces a save error without replacing settings or refreshing", async () => {
  mocks.settings.mockResolvedValue(INITIAL);
  mocks.updateSettings.mockRejectedValue(new Error("invalid quiet hours"));

  const { result } = renderHook(() => useNotificationSettings());
  await waitFor(() => expect(result.current.loading).toBe(false));

  let ok = true;
  await act(async () => { ok = await result.current.save({ quiet_hours: { start: "25:00" } }); });
  expect(ok).toBe(false);
  expect(result.current.error).toBe("invalid quiet hours");
  expect(result.current.settings).toEqual(INITIAL);
  expect(result.current.busy).toBe(false);
  expect(mocks.settings).toHaveBeenCalledTimes(1);
});

it("drops a stale load response that resolves after a newer one", async () => {
  const stale: NotificationSettings = {
    quiet_hours: { enabled: true, start: "23:00", end: "06:00" },
  };
  const fresh: NotificationSettings = {
    quiet_hours: { enabled: true, start: "21:00", end: "07:00" },
  };
  let resolveStale!: (value: NotificationSettings) => void;
  mocks.settings
    .mockReturnValueOnce(new Promise<NotificationSettings>((resolve) => { resolveStale = resolve; }))
    .mockResolvedValueOnce(fresh);

  const { result } = renderHook(() => useNotificationSettings());
  expect(result.current.loading).toBe(true);

  await act(async () => { await result.current.refresh(); });
  expect(result.current.settings).toEqual(fresh);
  expect(result.current.loading).toBe(false);

  await act(async () => {
    resolveStale(stale);
    await Promise.resolve();
  });
  expect(result.current.settings).toEqual(fresh);
  expect(result.current.loading).toBe(false);
});
