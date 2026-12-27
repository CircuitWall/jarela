// @vitest-environment jsdom
import { fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, expect, it, vi } from "vitest";
import { SettingsPanel } from "./SettingsPanel";

const mockApp = vi.hoisted(() => ({
  state: {
    experienceMode: "essential" as "essential" | "full",
    selectedItem: {} as { settings?: string },
  },
  dispatch: vi.fn(),
}));

vi.mock("@/contexts/AppContext", () => ({
  useAppContext: () => ({ state: mockApp.state, dispatch: mockApp.dispatch }),
}));
vi.mock("@/hooks/useSettingsAttention", () => ({
  useSettingsAttention: () => ({ credentials: false, models: false }),
}));

// Panels are mocked so the Settings routing contract never pulls panel data or fetches.
vi.mock("@/components/credentials/CredentialsPanel", () => ({
  CredentialsListPanel: () => <div data-testid="panel-credentials" />,
}));
vi.mock("@/components/models/ModelsPanel", () => ({
  ModelsPanel: () => <div data-testid="panel-models" />,
}));
vi.mock("./AppearancePanel", () => ({
  AppearancePanel: () => <div data-testid="panel-appearance" />,
}));
vi.mock("./NotificationSettingsPanel", () => ({
  NotificationSettingsPanel: () => <div data-testid="panel-notifications" />,
}));
vi.mock("@/components/logs/LogsPanel", () => ({
  LogsPanel: () => <div data-testid="panel-logs" />,
}));
vi.mock("@/components/harness/HarnessPanel", () => ({
  HarnessPanel: () => <div data-testid="panel-harness" />,
}));
vi.mock("@/components/profile/SecurityPanel", () => ({
  SecurityPanel: () => <div data-testid="panel-privacy" />,
}));
vi.mock("@/components/profile/RedactionPanel", () => ({
  RedactionPanel: () => <div data-testid="panel-redaction" />,
}));
vi.mock("./ArtifactLifecyclePanel", () => ({
  ArtifactLifecyclePanel: () => <div data-testid="panel-artifacts" />,
}));
vi.mock("@/components/integrations/NetworkPanel", () => ({
  NetworkPanel: () => <div data-testid="panel-networking" />,
}));
vi.mock("@/components/env/EnvVarsPanel", () => ({
  EnvVarsPanel: () => <div data-testid="panel-environment" />,
}));

function tabLabels(): string[] {
  return screen.getAllByRole("tab").map((tab) => tab.textContent ?? "");
}

function selectedTabLabels(): string[] {
  return screen.getAllByRole("tab", { selected: true }).map((tab) => tab.textContent ?? "");
}

beforeEach(() => {
  mockApp.state.experienceMode = "essential";
  mockApp.state.selectedItem = {};
  mockApp.dispatch.mockClear();
});

it("shows the five everyday sub-tabs with Credentials selected", () => {
  render(<SettingsPanel />);

  expect(tabLabels()).toEqual(["Credentials", "Models", "Appearance", "Notifications", "Logs"]);
  expect(selectedTabLabels()).toEqual(["Credentials"]);
});

it("keeps the same everyday sub-tabs in Full mode", () => {
  mockApp.state.experienceMode = "full";
  render(<SettingsPanel />);

  expect(tabLabels()).toEqual(["Credentials", "Models", "Appearance", "Notifications", "Logs"]);
  expect(screen.queryByRole("tab", { name: "Harnesses" })).toBeNull();
});

it("renders a Full-mode advanced destination without the everyday tab strip", () => {
  mockApp.state.experienceMode = "full";
  mockApp.state.selectedItem = { settings: "privacy" };
  render(<SettingsPanel />);

  expect(screen.queryByRole("tablist", { name: "Settings sub-section" })).toBeNull();
  expect(screen.getByRole("button", { name: "Settings" })).toBeTruthy();
  expect(screen.getByText("Privacy & security")).toBeTruthy();
  expect(screen.getByTestId("panel-privacy")).toBeTruthy();
});

it("gates an advanced destination in Essential mode and offers the switch", () => {
  mockApp.state.selectedItem = { settings: "privacy" };
  render(<SettingsPanel />);

  expect(screen.getByRole("status").textContent).toBe(
    "Privacy & security is available in Full mode from the Advanced menu.",
  );
  expect(selectedTabLabels()).toEqual(["Credentials"]);
  expect(screen.queryByTestId("panel-privacy")).toBeNull();

  fireEvent.click(screen.getByRole("button", { name: "Switch to Full mode" }));
  expect(mockApp.dispatch).toHaveBeenCalledWith({ type: "SET_EXPERIENCE_MODE", mode: "full" });
});

it("returns to everyday Settings from the advanced breadcrumb", () => {
  mockApp.state.experienceMode = "full";
  mockApp.state.selectedItem = { settings: "harness" };
  render(<SettingsPanel />);

  fireEvent.click(screen.getByRole("button", { name: "Settings" }));
  expect(mockApp.dispatch).toHaveBeenCalledWith({
    type: "SET_SELECTION",
    tab: "settings",
    itemId: "credentials",
  });
});

it("keeps Logs as an everyday tab", () => {
  mockApp.state.selectedItem = { settings: "logs" };
  render(<SettingsPanel />);

  expect(selectedTabLabels()).toEqual(["Logs"]);
  expect(screen.getByTestId("panel-logs")).toBeTruthy();
});

it("opens the Notifications panel from the everyday sub-tabs", () => {
  mockApp.state.selectedItem = { settings: "notifications" };
  render(<SettingsPanel />);

  expect(selectedTabLabels()).toEqual(["Notifications"]);
  expect(screen.getByTestId("panel-notifications")).toBeTruthy();
});

it("resolves legacy defaults to the Environment variables destination", () => {
  mockApp.state.experienceMode = "full";
  mockApp.state.selectedItem = { settings: "defaults" };
  render(<SettingsPanel />);

  expect(screen.getByText("Environment variables")).toBeTruthy();
  expect(screen.getByTestId("panel-environment")).toBeTruthy();
});

it("resolves the legacy harness deep link to the Harnesses destination", () => {
  mockApp.state.experienceMode = "full";
  mockApp.state.selectedItem = { settings: "harness" };
  render(<SettingsPanel />);

  expect(screen.getByText("Harnesses")).toBeTruthy();
  expect(screen.getByTestId("panel-harness")).toBeTruthy();
});

it("lets settings content use the full workspace width", () => {
  render(<SettingsPanel />);

  expect(screen.getByTestId("panel-credentials").closest(".workspace-panel")).toBeTruthy();
});
