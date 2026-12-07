// @vitest-environment jsdom
import { fireEvent, render, screen, within } from "@testing-library/react";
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

// Panels are mocked so the tab-strip contract never pulls panel data or fetches.
vi.mock("@/components/credentials/CredentialsPanel", () => ({
  CredentialsListPanel: () => <div data-testid="panel-credentials" />,
}));
vi.mock("@/components/models/ModelsPanel", () => ({
  ModelsPanel: () => <div data-testid="panel-models" />,
}));
vi.mock("./AppearancePanel", () => ({
  AppearancePanel: () => <div data-testid="panel-appearance" />,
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

it("shows only the normal sub-tabs, in order, with Credentials selected in Essential mode", () => {
  render(<SettingsPanel />);

  expect(tabLabels()).toEqual(["Credentials", "Models", "Appearance", "Logs"]);
  expect(selectedTabLabels()).toEqual(["Credentials"]);
  const tablist = screen.getByRole("tablist", { name: "Settings sub-section" });
  expect(within(tablist).queryByText("Advanced")).toBeNull();
});

it("shows every sub-tab in tier order in Full mode", () => {
  mockApp.state.experienceMode = "full";
  render(<SettingsPanel />);

  expect(tabLabels()).toEqual([
    "Credentials",
    "Models",
    "Appearance",
    "Logs",
    "Harnesses",
    "Privacy & security",
    "Networking",
    "Environment variables",
  ]);
  const tablist = screen.getByRole("tablist", { name: "Settings sub-section" });
  expect(within(tablist).getByText("Advanced").getAttribute("aria-hidden")).toBe("true");
});

it("gates an advanced tab requested in Essential mode without mounting it", () => {
  mockApp.state.selectedItem = { settings: "privacy" };
  render(<SettingsPanel />);

  expect(screen.getByRole("status").textContent).toBe(
    "Privacy & security is available in Full mode.",
  );
  expect(selectedTabLabels()).toEqual(["Credentials"]);
  expect(screen.queryByRole("tab", { name: "Privacy & security" })).toBeNull();
  expect(screen.queryByTestId("panel-privacy")).toBeNull();
  expect(screen.queryByTestId("panel-credentials")).toBeNull();
});

it("asks to switch to Full mode instead of switching automatically", () => {
  mockApp.state.selectedItem = { settings: "privacy" };
  render(<SettingsPanel />);

  expect(mockApp.dispatch).not.toHaveBeenCalled();

  fireEvent.click(screen.getByRole("button", { name: "Switch to Full mode" }));

  expect(mockApp.dispatch).toHaveBeenCalledTimes(1);
  expect(mockApp.dispatch.mock.calls[0][0]).toEqual({ type: "SET_EXPERIENCE_MODE", mode: "full" });
});

it("mounts the requested advanced tab in Full mode with no gate", () => {
  mockApp.state.experienceMode = "full";
  mockApp.state.selectedItem = { settings: "privacy" };
  render(<SettingsPanel />);

  expect(selectedTabLabels()).toEqual(["Privacy & security"]);
  expect(screen.getByTestId("panel-privacy")).toBeTruthy();
  expect(screen.queryByRole("status")).toBeNull();
  expect(screen.queryByRole("button", { name: "Switch to Full mode" })).toBeNull();
});

it("keeps Logs available in Essential mode", () => {
  mockApp.state.selectedItem = { settings: "logs" };
  render(<SettingsPanel />);

  expect(selectedTabLabels()).toEqual(["Logs"]);
  expect(screen.getByTestId("panel-logs")).toBeTruthy();
  expect(screen.queryByRole("status")).toBeNull();
});

it("resolves the legacy defaults deep link to Environment variables in Full mode", () => {
  mockApp.state.experienceMode = "full";
  mockApp.state.selectedItem = { settings: "defaults" };
  render(<SettingsPanel />);

  expect(selectedTabLabels()).toEqual(["Environment variables"]);
  expect(screen.getByTestId("panel-environment")).toBeTruthy();
});

it("resolves the harness deep link to Harnesses in Full mode", () => {
  mockApp.state.experienceMode = "full";
  mockApp.state.selectedItem = { settings: "harness" };
  render(<SettingsPanel />);

  expect(selectedTabLabels()).toEqual(["Harnesses"]);
  expect(screen.getByTestId("panel-harness")).toBeTruthy();
});

it("lets settings content use the full workspace width", () => {
  render(<SettingsPanel />);

  expect(screen.getByTestId("panel-credentials").closest(".workspace-panel")).toBeTruthy();
});
