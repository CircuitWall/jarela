// @vitest-environment jsdom

import { act, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { BuildMismatchBanner } from "./BuildMismatchBanner";

const mocks = vi.hoisted(() => ({
  fetchHealthDetails: vi.fn(),
}));

vi.mock("@/api/health", () => ({
  fetchHealthDetails: mocks.fetchHealthDetails,
}));

type BuildFields = {
  build_id: string | null;
  installed_build_id: string | null;
};

function healthResponse(build?: BuildFields) {
  return {
    agents: ["default"],
    crypto: { source: "keychain" },
    ...(build
      ? {
          build: {
            build_id: build.build_id,
            commit: null,
            installed_at: null,
            process_started_at: null,
            installed_build_id: build.installed_build_id,
          },
        }
      : {}),
  };
}

async function renderSettled() {
  render(<BuildMismatchBanner />);
  // Flush the resolved health request and any state update it schedules.
  await act(async () => {});
}

beforeEach(() => {
  mocks.fetchHealthDetails.mockReset();
});

describe("BuildMismatchBanner", () => {
  it("reports both shortened ids and asks the operator to restart when the running build is stale", async () => {
    mocks.fetchHealthDetails.mockResolvedValue(
      healthResponse({
        build_id: "9f1c2d3e4b5a6978",
        installed_build_id: "ab12cd34ef567890",
      }),
    );

    await renderSettled();

    const banner = screen.getByRole("status");
    expect(banner.getAttribute("aria-live")).toBe("polite");
    expect(banner.textContent).toContain("9f1c2d3e");
    expect(banner.textContent).not.toContain("9f1c2d3e4b5a6978");
    expect(banner.textContent).toContain("ab12cd34");
    expect(banner.textContent).not.toContain("ab12cd34ef567890");
    expect(banner.textContent).toContain("older build");
    expect(banner.textContent).toContain("Restart Jarela");
  });

  it("renders nothing when the running build matches the installed build", async () => {
    mocks.fetchHealthDetails.mockResolvedValue(
      healthResponse({
        build_id: "same1234567890ab",
        installed_build_id: "same1234567890ab",
      }),
    );

    await renderSettled();

    expect(mocks.fetchHealthDetails).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("status")).toBeNull();
  });

  it("renders nothing when either build id is null", async () => {
    const responses = [
      healthResponse({ build_id: null, installed_build_id: null }),
      healthResponse({ build_id: "9f1c2d3e", installed_build_id: null }),
      healthResponse({ build_id: null, installed_build_id: "ab12cd34" }),
    ];

    for (const response of responses) {
      mocks.fetchHealthDetails.mockResolvedValue(response);
      const { unmount } = render(<BuildMismatchBanner />);
      await act(async () => {});
      expect(mocks.fetchHealthDetails).toHaveBeenCalledTimes(1);
      expect(screen.queryByRole("status")).toBeNull();
      unmount();
      mocks.fetchHealthDetails.mockReset();
    }
  });

  it("renders nothing when the server omits the build block", async () => {
    mocks.fetchHealthDetails.mockResolvedValue(healthResponse());

    await renderSettled();

    expect(mocks.fetchHealthDetails).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("status")).toBeNull();
  });

  it("renders nothing when the health request fails", async () => {
    mocks.fetchHealthDetails.mockRejectedValue(
      new Error("Runtime diagnostics request failed"),
    );

    await renderSettled();

    expect(mocks.fetchHealthDetails).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("status")).toBeNull();
  });
});
