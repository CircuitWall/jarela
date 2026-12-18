// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { InstallAppStatus } from "./InstallAppStatus";

type Platform = "chromium" | "ios-safari" | "other";
interface FakeInstallState {
  isStandalone: boolean;
  installed: boolean;
  canPrompt: boolean;
  platform: Platform;
}

const hook = vi.hoisted(() => ({
  state: {
    isStandalone: false,
    installed: false,
    canPrompt: false,
    platform: "other",
  } as FakeInstallState,
  promptInstall: vi.fn(),
}));

vi.mock("@/hooks/usePwaInstall", () => ({
  usePwaInstall: () => ({
    state: hook.state,
    commands: { promptInstall: hook.promptInstall },
    ...hook.state,
    promptInstall: hook.promptInstall,
  }),
}));

function setState(overrides: Partial<FakeInstallState> = {}) {
  hook.state = {
    isStandalone: false,
    installed: false,
    canPrompt: false,
    platform: "other",
    ...overrides,
  };
}

beforeEach(() => {
  setState();
  hook.promptInstall.mockReset().mockResolvedValue("accepted");
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe("InstallAppStatus", () => {
  it("offers the Chromium install prompt and triggers it on click", () => {
    setState({ platform: "chromium", canPrompt: true });
    render(<InstallAppStatus />);

    const button = screen.getByRole("button", { name: "Install Jarela app" });
    expect(button.className).toContain("control-tap");
    expect(button.className).toContain("min-h-11");
    expect(button.className).not.toContain("fixed");
    expect(screen.getByText(/full-screen window/)).toBeTruthy();

    fireEvent.click(button);
    expect(hook.promptInstall).toHaveBeenCalledTimes(1);
  });

  it("shows truthful browser guidance when the Chromium prompt is unavailable", () => {
    setState({ platform: "chromium", canPrompt: false });
    render(<InstallAppStatus />);

    expect(screen.queryByRole("button", { name: "Install Jarela app" })).toBeNull();
    const status = screen.getByRole("status");
    expect(status.textContent).toContain("Install Jarela app");
    expect(status.textContent).toContain("address bar or menu");
  });

  it("shows Share to Add to Home Screen guidance on iOS Safari", () => {
    setState({ platform: "ios-safari" });
    render(<InstallAppStatus />);

    expect(screen.queryByRole("button")).toBeNull();
    const status = screen.getByRole("status");
    expect(status.textContent).toContain("Add to Home Screen");
    expect(status.textContent).toContain("Share → Add to Home Screen");
  });

  it.each([
    { label: "standalone", state: { platform: "chromium", isStandalone: true, installed: true, canPrompt: false } },
    { label: "installed", state: { platform: "chromium", isStandalone: false, installed: true, canPrompt: false } },
    { label: "iOS standalone", state: { platform: "ios-safari", isStandalone: true, installed: true, canPrompt: false } },
    { label: "unsupported platform", state: { platform: "other", isStandalone: false, installed: false, canPrompt: false } },
  ] satisfies Array<{ label: string; state: Partial<FakeInstallState> }>)("renders nothing in $label state", ({ state }) => {
    setState(state);
    const { container } = render(<InstallAppStatus />);
    expect(container.innerHTML).toBe("");
  });
});
