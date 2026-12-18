// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { NotificationStatus } from "./NotificationStatus";

type Permission = "unsupported" | "default" | "granted" | "denied";
interface FakePushState {
  permission: Permission;
  backgroundSupported: boolean;
  subscribed: boolean;
  requiresInstall: boolean;
  busy: boolean;
  error: string | null;
}

const hook = vi.hoisted(() => ({
  state: {
    permission: "unsupported",
    backgroundSupported: false,
    subscribed: false,
    requiresInstall: false,
    busy: false,
    error: null,
  } as FakePushState,
  enable: vi.fn(),
  refresh: vi.fn(),
}));

vi.mock("@/hooks/usePushNotifications", () => ({
  usePushNotifications: () => ({
    state: hook.state,
    commands: { enable: hook.enable, refresh: hook.refresh },
    ...hook.state,
    enable: hook.enable,
    refresh: hook.refresh,
  }),
}));

function setState(overrides: Partial<FakePushState> = {}) {
  hook.state = {
    permission: "unsupported",
    backgroundSupported: false,
    subscribed: false,
    requiresInstall: false,
    busy: false,
    error: null,
    ...overrides,
  };
}

beforeEach(() => {
  setState();
  hook.enable.mockReset().mockResolvedValue(undefined);
  hook.refresh.mockReset().mockResolvedValue(undefined);
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe("NotificationStatus", () => {
  it("guides mobile Safari users to install before enabling alerts", () => {
    setState({ permission: "default", backgroundSupported: true, requiresInstall: true });
    render(<NotificationStatus />);

    const status = screen.getByRole("status");
    expect(status.textContent).toContain("Add Jarela to your Home Screen");
    expect(status.textContent).toContain("Share → Add to Home Screen");
    expect(screen.queryByRole("button", { name: "Enable system alerts" })).toBeNull();
  });

  it("renders nothing when notifications are unsupported", () => {
    setState({ permission: "unsupported" });
    const { container } = render(<NotificationStatus />);
    expect(container.innerHTML).toBe("");
  });

  it("explains how to re-enable alerts when browser permission is denied", () => {
    setState({ permission: "denied" });
    render(<NotificationStatus />);

    const status = screen.getByRole("status");
    expect(status.textContent).toContain("System alerts are blocked");
    expect(status.textContent).toContain("browser site settings");
    expect(status.className).toContain("control-tap");
    expect(screen.queryByRole("button", { name: "Enable system alerts" })).toBeNull();
  });

  it("enables alerts from the Preferences row and describes background delivery", () => {
    setState({ permission: "default", backgroundSupported: true });
    render(<NotificationStatus />);

    const button = screen.getByRole("button", { name: "Enable system alerts" });
    expect(button.className).toContain("control-tap");
    expect(button.className).toContain("min-h-11");
    expect(button.className).not.toContain("fixed");
    expect(button.className).not.toContain("absolute");
    expect(screen.getByText("Get alerts when Jarela isn't focused.")).toBeTruthy();

    fireEvent.click(button);
    expect(hook.enable).toHaveBeenCalledTimes(1);
  });

  it("describes foreground-only delivery when background push is unsupported", () => {
    setState({ permission: "default", backgroundSupported: false });
    render(<NotificationStatus />);

    expect(screen.getByText("Get alerts while Jarela is open.")).toBeTruthy();
  });

  it("disables the enable action while busy", () => {
    setState({ permission: "default", backgroundSupported: true, busy: true });
    render(<NotificationStatus />);

    const button = screen.getByRole("button", { name: "Enable system alerts" }) as HTMLButtonElement;
    expect(button.disabled).toBe(true);
    expect(button.getAttribute("aria-busy")).toBe("true");
    fireEvent.click(button);
    expect(hook.enable).not.toHaveBeenCalled();
  });

  it("shows an error visibly alongside the enable action", () => {
    setState({ permission: "default", backgroundSupported: true, error: "Push public key is invalid." });
    render(<NotificationStatus />);

    expect(screen.getByRole("button", { name: "Enable system alerts" })).toBeTruthy();
    expect(screen.getByRole("alert").textContent).toContain("Push public key is invalid.");
    expect(screen.getByText("Push public key is invalid.")).toBeTruthy();
  });

  it("hides when permission is granted and there is no error", () => {
    setState({ permission: "granted", backgroundSupported: true, subscribed: true });
    const { container } = render(<NotificationStatus />);
    expect(container.innerHTML).toBe("");
  });

  it("surfaces granted-state errors with a working retry action", () => {
    setState({
      permission: "granted",
      backgroundSupported: true,
      error: "Could not register this device for push notifications.",
    });
    render(<NotificationStatus />);

    expect(screen.getByText("System alerts need attention")).toBeTruthy();
    expect(screen.getByRole("alert").textContent).toContain("Could not register this device for push notifications.");
    const retry = screen.getByRole("button", { name: "Retry" });
    expect(retry.className).toContain("min-h-11");
    fireEvent.click(retry);
    expect(hook.refresh).toHaveBeenCalledTimes(1);
  });

  it("disables retry while a granted-state retry is busy", () => {
    setState({
      permission: "granted",
      backgroundSupported: true,
      busy: true,
      error: "Could not register this device for push notifications.",
    });
    render(<NotificationStatus />);

    const retry = screen.getByRole("button", { name: "Retry" }) as HTMLButtonElement;
    expect(retry.disabled).toBe(true);
    expect(retry.getAttribute("aria-busy")).toBe("true");
  });
});
