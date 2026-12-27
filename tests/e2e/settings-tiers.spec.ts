import { test, expect } from "./fixtures";
import {
  dismissOverlayBanners,
  enableEssentialExperienceMode,
  enableFullExperienceMode,
  seedMockAgent,
  waitForAppReady,
} from "./helpers";

// Settings keeps the five everyday tabs. Full mode adds the advanced
// destinations to the main navigation's Advanced group; each opens its panel
// in the Settings surface without the everyday tab strip.

const NORMAL_TABS = ["Credentials", "Models", "Appearance", "Notifications", "Logs"] as const;
const ADVANCED_ITEMS = [
  "Harnesses",
  "Privacy & security",
  "Networking",
  "Environment variables",
] as const;

async function openMenu(page: import("@playwright/test").Page) {
  const navigation = page.getByRole("navigation", { name: "Main navigation" });
  if (!(await navigation.isVisible())) {
    await page.getByRole("button", { name: "Menu", exact: true }).click();
  }
  await expect(navigation).toBeVisible();
  return navigation;
}

async function openSettings(page: import("@playwright/test").Page) {
  const navigation = await openMenu(page);
  await navigation.getByRole("button", { name: "Settings", exact: true }).click();
  const tabs = page.getByRole("tablist", { name: "Settings sub-section" });
  await expect(tabs).toBeVisible();
  return { navigation, tabs };
}

async function openAdvancedGroup(page: import("@playwright/test").Page) {
  const navigation = await openMenu(page);
  await navigation.locator("summary").filter({ hasText: "Advanced" }).click();
  return navigation;
}

async function openAdvancedItem(page: import("@playwright/test").Page, label: string) {
  const navigation = await openAdvancedGroup(page);
  await navigation.getByRole("button", { name: label, exact: true }).click();
  await expect(page).toHaveURL(/tab=settings&item=/);
}

function workspace(page: import("@playwright/test").Page) {
  return page.getByTestId("workspace-content");
}

test.describe("Everyday Settings in Essential mode", () => {
  test.beforeEach(async ({ request, page }) => {
    await seedMockAgent(request);
    await dismissOverlayBanners(page);
    await enableEssentialExperienceMode(page);
    await page.goto("/");
    await expect(page.getByPlaceholder("Message…")).toBeVisible({ timeout: 15_000 });
    await waitForAppReady(page);
  });

  test("Settings shows the five everyday tabs and no Advanced group", async ({ page }) => {
    const { navigation, tabs } = await openSettings(page);

    await expect(tabs.getByRole("tab")).toHaveText([...NORMAL_TABS]);
    await expect(navigation.locator("summary").filter({ hasText: "Advanced" })).toHaveCount(0);

    for (const label of ADVANCED_ITEMS) {
      await expect(tabs.getByRole("tab", { name: label, exact: true })).toHaveCount(0);
      await expect(navigation.getByRole("button", { name: label, exact: true })).toHaveCount(0);
    }
  });

  test("advanced deep link is gated and switches to Full mode", async ({ page }) => {
    await page.goto("/?tab=settings&item=privacy");
    await waitForAppReady(page);

    const tabs = page.getByRole("tablist", { name: "Settings sub-section" });
    const gate = page.getByRole("status").filter({
      hasText: "Privacy & security is available in Full mode from the Advanced menu.",
    });

    await expect(gate).toHaveText(
      "Privacy & security is available in Full mode from the Advanced menu.",
    );
    await expect(
      tabs.getByRole("tab", { name: "Credentials", exact: true }),
    ).toHaveAttribute("aria-selected", "true");
    await expect(
      tabs.getByRole("tab", { name: "Privacy & security", exact: true }),
    ).toHaveCount(0);

    await page.getByRole("button", { name: "Switch to Full mode", exact: true }).click();

    await expect(workspace(page).getByText("Privacy & security", { exact: true })).toBeVisible();
    await expect(page.getByRole("tablist", { name: "Settings sub-section" })).toHaveCount(0);
  });

  test("Logs stays available and selectable in Essential mode", async ({ page }) => {
    const { tabs } = await openSettings(page);

    const logsTab = tabs.getByRole("tab", { name: "Logs", exact: true });
    await expect(logsTab).toBeVisible();
    await logsTab.click();
    await expect(logsTab).toHaveAttribute("aria-selected", "true");
  });

  test("legacy credentials deep link still reaches Network & environment in Essential mode", async ({
    page,
  }) => {
    // Deliberate compatibility escape hatch: the pre-consolidation
    // ?tab=credentials&item=network route must keep working even though
    // Networking is otherwise Full-only under the Advanced menu.
    await page.goto("/?tab=credentials&item=network");
    await waitForAppReady(page);

    await expect(
      page.getByRole("heading", { name: "Network & environment", exact: true }),
    ).toBeVisible();
  });
});

test.describe("Advanced Settings in Full mode", () => {
  test.beforeEach(async ({ request, page }) => {
    await seedMockAgent(request);
    await dismissOverlayBanners(page);
    await enableFullExperienceMode(page);
    await page.goto("/");
    await expect(page.getByPlaceholder("Message…")).toBeVisible({ timeout: 15_000 });
    await waitForAppReady(page);
  });

  test("Settings keeps the everyday tabs and the Advanced group lists destinations", async ({ page }) => {
    const { navigation, tabs } = await openSettings(page);
    await expect(tabs.getByRole("tab")).toHaveText([...NORMAL_TABS]);
    for (const label of ADVANCED_ITEMS) {
      await expect(tabs.getByRole("tab", { name: label, exact: true })).toHaveCount(0);
    }

    await openMenu(page);
    await navigation.locator("summary").filter({ hasText: "Advanced" }).click();
    for (const label of ADVANCED_ITEMS) {
      await expect(navigation.getByRole("button", { name: label, exact: true })).toBeVisible();
    }

    await navigation.getByRole("button", { name: "Privacy & security", exact: true }).click();
    await expect(page).toHaveURL(/tab=settings&item=privacy/);
    await expect(workspace(page).getByText("Privacy & security", { exact: true })).toBeVisible();
    await expect(page.getByRole("tablist", { name: "Settings sub-section" })).toHaveCount(0);
  });

  test("the Settings menu returns from an advanced destination", async ({ page }) => {
    await openAdvancedItem(page, "Privacy & security");
    await expect(page.getByRole("tablist", { name: "Settings sub-section" })).toHaveCount(0);

    const navigation = await openMenu(page);
    await navigation.getByRole("button", { name: "Settings", exact: true }).click();

    const tabs = page.getByRole("tablist", { name: "Settings sub-section" });
    await expect(tabs).toBeVisible();
    await expect(page).toHaveURL(/item=credentials/);
    await expect(
      tabs.getByRole("tab", { name: "Credentials", exact: true }),
    ).toHaveAttribute("aria-selected", "true");
  });

  test("legacy harness deep link opens the destination", async ({ page }) => {
    await page.goto("/?tab=settings&item=harness");
    await waitForAppReady(page);

    await expect(page.getByRole("heading", { name: "Harnesses", exact: true })).toBeVisible();
    await expect(page.getByRole("tablist", { name: "Settings sub-section" })).toHaveCount(0);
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
