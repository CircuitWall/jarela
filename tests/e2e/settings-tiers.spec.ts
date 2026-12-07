import { test, expect } from "./fixtures";
import {
  dismissOverlayBanners,
  enableEssentialExperienceMode,
  enableFullExperienceMode,
  seedMockAgent,
  waitForAppReady,
} from "./helpers";

// Coverage for the Settings tier contract: normal sub-tabs are available in
// Essential mode, advanced sub-tabs only in Full mode, and a deep link to a
// hidden advanced tab in Essential is gated instead of mounting its panel.
// Each mode gets its own describe so the seeded experience mode never leaks
// across contexts.

const NORMAL_TABS = ["Credentials", "Models", "Appearance", "Logs"] as const;
const ADVANCED_TABS = ["Harnesses", "Privacy & security", "Networking", "Environment variables"] as const;

async function openMenu(page: import("@playwright/test").Page) {
  const navigation = page.getByRole("navigation", { name: "Main navigation" });
  if (!(await navigation.isVisible())) await page.getByRole("button", { name: "Menu", exact: true }).click();
  await expect(navigation).toBeVisible();
}

async function openSettings(page: import("@playwright/test").Page) {
  await openMenu(page);
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  const settingsTabs = page.getByRole("tablist", { name: "Settings sub-section" });
  await expect(settingsTabs).toBeVisible();
  return settingsTabs;
}

test.describe("Settings tiers in Essential mode", () => {
  test.beforeEach(async ({ request, page }) => {
    await seedMockAgent(request);
    await dismissOverlayBanners(page);
    await enableEssentialExperienceMode(page);
    await page.goto("/");
    await expect(page.getByPlaceholder("Message…")).toBeVisible({ timeout: 15_000 });
    await waitForAppReady(page);
  });

  test("Settings strip shows only the normal sub-tabs in order", async ({ page }) => {
    const settingsTabs = await openSettings(page);

    await expect(settingsTabs.getByRole("tab")).toHaveText([...NORMAL_TABS]);
    await expect(settingsTabs.getByText("Advanced", { exact: true })).toHaveCount(0);

    // Advanced tabs stay hidden until Full mode is enabled.
    for (const label of ADVANCED_TABS) {
      await expect(settingsTabs.getByRole("tab", { name: label, exact: true })).toHaveCount(0);
    }
  });

  test("advanced deep link is gated and switches to Full mode", async ({ page }) => {
    await page.goto("/?tab=settings&item=privacy");
    await waitForAppReady(page);

    const settingsTabs = page.getByRole("tablist", { name: "Settings sub-section" });
    const gate = page.getByRole("status").filter({
      hasText: "Privacy & security is available in Full mode.",
    });

    // The hidden requested tab must not mount its panel; the strip falls back
    // to Credentials while the gate explains the Full-mode requirement.
    await expect(gate).toHaveText("Privacy & security is available in Full mode.");
    await expect(
      settingsTabs.getByRole("tab", { name: "Credentials", exact: true }),
    ).toHaveAttribute("aria-selected", "true");
    await expect(
      settingsTabs.getByRole("tab", { name: "Privacy & security", exact: true }),
    ).toHaveCount(0);

    await page.getByRole("button", { name: "Switch to Full mode", exact: true }).click();

    // Switching mode reveals the requested tab selected and clears the gate.
    const privacyTab = settingsTabs.getByRole("tab", { name: "Privacy & security", exact: true });
    await expect(privacyTab).toBeVisible();
    await expect(privacyTab).toHaveAttribute("aria-selected", "true");
    await expect(gate).toHaveCount(0);
  });

  test("Logs stays available and selectable in Essential mode", async ({ page }) => {
    const settingsTabs = await openSettings(page);

    const logsTab = settingsTabs.getByRole("tab", { name: "Logs", exact: true });
    await expect(logsTab).toBeVisible();
    await logsTab.click();
    await expect(logsTab).toHaveAttribute("aria-selected", "true");
  });

  test("legacy credentials deep link still reaches Network & environment in Essential mode", async ({
    page,
  }) => {
    // Deliberate compatibility escape hatch: the pre-consolidation
    // ?tab=credentials&item=network route must keep working even though
    // Networking is otherwise Full-only under Settings.
    await page.goto("/?tab=credentials&item=network");
    await waitForAppReady(page);

    await expect(
      page.getByRole("heading", { name: "Network & environment", exact: true }),
    ).toBeVisible();
  });
});

test.describe("Settings tiers in Full mode", () => {
  test.beforeEach(async ({ request, page }) => {
    await seedMockAgent(request);
    await dismissOverlayBanners(page);
    await enableFullExperienceMode(page);
    await page.goto("/");
    await expect(page.getByPlaceholder("Message…")).toBeVisible({ timeout: 15_000 });
    await waitForAppReady(page);
  });

  test("Settings strip shows normal then advanced sub-tabs in order", async ({ page }) => {
    const settingsTabs = await openSettings(page);

    await expect(settingsTabs.getByRole("tab")).toHaveText([...NORMAL_TABS, ...ADVANCED_TABS]);
    await expect(settingsTabs.getByText("Advanced", { exact: true })).toBeVisible();

    const privacyTab = settingsTabs.getByRole("tab", { name: "Privacy & security", exact: true });
    await privacyTab.click();
    await expect(privacyTab).toHaveAttribute("aria-selected", "true");
  });
});

test("top status banners do not cover the Settings sub-tab strip", async ({ page, request }) => {
  await seedMockAgent(request);
  // Force a deterministic top banner: a running/installed build-id mismatch
  // renders BuildMismatchBanner regardless of the host's keychain state.
  await page.route("**/api/v1/health", async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        status: "ok",
        agents: [],
        crypto: { source: "keychain" },
        build_id: "running-build",
        commit: "test",
        installed_at: null,
        process_started_at: null,
        installed_build_id: "installed-build",
      }),
    });
  });
  await page.goto("/?tab=settings");
  await waitForAppReady(page);

  const banner = page.getByTestId("top-status-banners");
  await expect(page.getByText("Stale build:")).toBeVisible();

  const bannerBox = await banner.boundingBox();
  const tabsBox = await page
    .getByRole("tablist", { name: "Settings sub-section" })
    .boundingBox();
  expect(bannerBox).not.toBeNull();
  expect(tabsBox).not.toBeNull();
  expect(tabsBox!.y).toBeGreaterThanOrEqual(bannerBox!.y + bannerBox!.height - 1);
});
