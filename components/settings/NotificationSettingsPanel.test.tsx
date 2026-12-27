// @vitest-environment jsdom
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, expect, it, vi } from "vitest";
import type { NotificationSettings } from "@/api/notification-settings";
import { NotificationSettingsPanel } from "./NotificationSettingsPanel";

const mocks = vi.hoisted(() => ({
  settings: vi.fn(),
  updateSettings: vi.fn(),
}));

vi.mock("@/api/client", () => ({
  api: { notifications: { settings: mocks.settings, updateSettings: mocks.updateSettings } },
}));

const DEFAULTS: NotificationSettings = {
  quiet_hours: { enabled: true, start: "22:00", end: "08:00" },
};

beforeEach(() => {
  mocks.settings.mockReset();
  mocks.updateSettings.mockReset();
});

it("shows a loading state until notification settings arrive", async () => {
  let resolve!: (value: NotificationSettings) => void;
  mocks.settings.mockReturnValue(new Promise<NotificationSettings>((r) => { resolve = r; }));
  render(<NotificationSettingsPanel />);

  expect(screen.getByText("Loading notification settings…")).toBeTruthy();
  expect(screen.queryByLabelText("Start")).toBeNull();

  await act(async () => { resolve(DEFAULTS); });
  expect(await screen.findByLabelText("Start")).toBeTruthy();
});

it("renders the saved quiet hours and the scope explanation", async () => {
  mocks.settings.mockResolvedValue(DEFAULTS);
  render(<NotificationSettingsPanel />);

  const start = await screen.findByLabelText("Start") as HTMLInputElement;
  const end = screen.getByLabelText("End") as HTMLInputElement;
  const enabled = screen.getByRole("checkbox", { name: "Enable quiet hours" }) as HTMLInputElement;
  expect(start.value).toBe("22:00");
  expect(end.value).toBe("08:00");
  expect(enabled.checked).toBe(true);

  expect(screen.getByText(/Quiet hours apply to system notifications, Web Push, and follow-up scheduling/)).toBeTruthy();
  expect(screen.getByText(/Scheduled tasks and agent runs still run on time/)).toBeTruthy();
});

it("saves only the changed quiet-hours fields and confirms success", async () => {
  const next: NotificationSettings = {
    quiet_hours: { enabled: false, start: "21:30", end: "08:00" },
  };
  mocks.settings.mockResolvedValueOnce(DEFAULTS).mockResolvedValueOnce(next);
  mocks.updateSettings.mockResolvedValue(next);
  render(<NotificationSettingsPanel />);

  const start = await screen.findByLabelText("Start") as HTMLInputElement;
  fireEvent.change(start, { target: { value: "21:30" } });
  fireEvent.click(screen.getByRole("checkbox", { name: "Enable quiet hours" }));
  fireEvent.click(screen.getByRole("button", { name: "Save quiet hours" }));

  await waitFor(() => expect(mocks.updateSettings).toHaveBeenCalledWith({
    quiet_hours: { enabled: false, start: "21:30" },
  }));
  expect(await screen.findByText("Quiet hours saved.")).toBeTruthy();
  expect(mocks.settings).toHaveBeenCalledTimes(1);
  expect((screen.getByLabelText("Start") as HTMLInputElement).value).toBe("21:30");
  expect((screen.getByRole("checkbox", { name: "Enable quiet hours" }) as HTMLInputElement).checked).toBe(false);
});

it("disables the controls while saving", async () => {
  const next: NotificationSettings = {
    quiet_hours: { enabled: true, start: "21:45", end: "08:00" },
  };
  mocks.settings.mockResolvedValueOnce(DEFAULTS).mockResolvedValue(next);
  let resolveUpdate!: (value: NotificationSettings) => void;
  mocks.updateSettings.mockReturnValue(new Promise<NotificationSettings>((r) => { resolveUpdate = r; }));
  render(<NotificationSettingsPanel />);

  const start = await screen.findByLabelText("Start") as HTMLInputElement;
  fireEvent.change(start, { target: { value: "21:45" } });
  fireEvent.click(screen.getByRole("button", { name: "Save quiet hours" }));

  await waitFor(() => expect((screen.getByRole("button", { name: "Saving…" }) as HTMLButtonElement).disabled).toBe(true));
  expect(start.disabled).toBe(true);
  expect((screen.getByLabelText("End") as HTMLInputElement).disabled).toBe(true);
  expect((screen.getByRole("checkbox", { name: "Enable quiet hours" }) as HTMLInputElement).disabled).toBe(true);

  await act(async () => { resolveUpdate(next); });
  await waitFor(() => expect(screen.getByText("Quiet hours saved.")).toBeTruthy());
  expect((screen.getByRole("button", { name: "Save quiet hours" }) as HTMLButtonElement).disabled).toBe(true);
  expect(start.disabled).toBe(false);
});

it("renders a load error and retries", async () => {
  mocks.settings.mockRejectedValueOnce(new Error("backend offline")).mockResolvedValueOnce(DEFAULTS);
  render(<NotificationSettingsPanel />);

  const alert = await screen.findByRole("alert");
  expect(alert.textContent).toContain("backend offline");
  expect(screen.queryByLabelText("Start")).toBeNull();

  fireEvent.click(screen.getByRole("button", { name: "Retry" }));
  expect(await screen.findByLabelText("Start")).toBeTruthy();
  expect(mocks.settings).toHaveBeenCalledTimes(2);
});

it("surfaces a save failure and keeps the draft", async () => {
  mocks.settings.mockResolvedValue(DEFAULTS);
  mocks.updateSettings.mockRejectedValue(new Error("invalid time"));
  render(<NotificationSettingsPanel />);

  const end = await screen.findByLabelText("End") as HTMLInputElement;
  fireEvent.change(end, { target: { value: "07:15" } });
  fireEvent.click(screen.getByRole("button", { name: "Save quiet hours" }));

  const alert = await screen.findByRole("alert");
  expect(alert.textContent).toContain("invalid time");
  expect(end.value).toBe("07:15");
  expect(screen.queryByText("Quiet hours saved.")).toBeNull();
  expect(mocks.settings).toHaveBeenCalledTimes(1);

  // Editing the draft clears the previous save error.
  fireEvent.change(end, { target: { value: "07:20" } });
  expect(screen.queryByRole("alert")).toBeNull();
});

it("validates HH:MM before saving", async () => {
  mocks.settings.mockResolvedValue(DEFAULTS);
  render(<NotificationSettingsPanel />);

  const end = await screen.findByLabelText("End") as HTMLInputElement;
  fireEvent.change(end, { target: { value: "" } });
  fireEvent.click(screen.getByRole("button", { name: "Save quiet hours" }));

  expect((await screen.findByRole("alert")).textContent).toContain("HH:MM");
  expect(mocks.updateSettings).not.toHaveBeenCalled();
});
