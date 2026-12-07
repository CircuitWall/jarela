import { test, expect } from "./fixtures";
import { dismissOverlayBanners, enableFullExperienceMode, seedMockAgent, waitForAppReady } from "./helpers";

// Coverage for the Credentials consolidation (Connections folded back in
// as a sub-tab) + Built-in tool toggles. Tests run serially: they share
// the dev-server's JARELA_DB_DIR, so toggles set by one test would leak.
test.describe.configure({ mode: "serial" });

test.beforeEach(async ({ request, page }) => {
  await seedMockAgent(request);
  // Reset every category to enabled so prior runs don't leak.
  const resp = await request.get("/api/v1/builtin-tools");
  if (resp.ok()) {
    const rows = (await resp.json()) as Array<{ category: string; enabled: boolean }>;
    for (const row of rows) {
      if (!row.enabled) {
        await request.patch("/api/v1/builtin-tools", {
          data: { category: row.category, enabled: true },
        });
      }
    }
  }
  await dismissOverlayBanners(page);
  await enableFullExperienceMode(page);
  await page.goto("/");
  await expect(page.getByPlaceholder("Message…")).toBeVisible({ timeout: 15_000 });
  await waitForAppReady(page);
});

async function openMenu(page: import("@playwright/test").Page) {
  const navigation = page.getByRole("navigation", { name: "Main navigation" });
  if (!(await navigation.isVisible())) await page.getByRole("button", { name: "Menu", exact: true }).click();
  await expect(navigation).toBeVisible();
}

test("Settings exposes Credentials, and Networking lives in the Advanced menu", async ({ page }) => {
  // Settings keeps the everyday tabs; Networking is a Full-mode destination
  // in the main navigation's Advanced group. This spec seeds Full mode in
  // beforeEach, so the group is rendered.
  await openMenu(page);
  await page.getByRole("button", { name: "Settings", exact: true }).click();

  const credentialsTab = page.getByRole("tab", { name: "Credentials", exact: true });
  await expect(credentialsTab).toBeVisible();
  await expect(page.getByRole("tab", { name: "Networking", exact: true })).toHaveCount(0);

  // Open the Credentials sub-tab → CredentialsListPanel renders with its heading.
  await credentialsTab.click();
  await expect(credentialsTab).toHaveAttribute("aria-selected", "true");
  await expect(page.getByRole("heading", { name: "Credentials" })).toBeVisible();

  // Networking opens from the main navigation's Advanced group.
  await openMenu(page);
  const navigation = page.getByRole("navigation", { name: "Main navigation" });
  await navigation.locator("summary").filter({ hasText: "Advanced" }).click();
  await navigation.getByRole("button", { name: "Networking", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Network & environment" })).toBeVisible();
});

test("deep link ?tab=credentials&item=network lands directly on Network & environment sub-tab", async ({ page }) => {
  await page.goto("/?tab=credentials&item=network");
  await expect(page.getByRole("tab", { name: "Network & environment" })).toHaveAttribute(
    "aria-selected",
    "true",
  );
  await expect(page.getByRole("heading", { name: "Network & environment" })).toBeVisible();
});

test("deep link ?tab=credentials&item=integrations (legacy) still lands on Network sub-tab", async ({ page }) => {
  await page.goto("/?tab=credentials&item=integrations");
  await expect(page.getByRole("tab", { name: "Network & environment" })).toHaveAttribute(
    "aria-selected",
    "true",
  );
});

test("Built-in tools panel lists categories and toggles persist", async ({ page, request }) => {
  await openMenu(page);
  const navigation = page.getByRole("navigation", { name: "Main navigation" });
  await navigation.locator("summary").filter({ hasText: "Advanced" }).click();
  await navigation.getByRole("button", { name: "Capabilities", exact: true }).click();
  // Packages is the default sub-tab and lists every built-in category.
  await expect(page.getByRole("heading", { name: "Packages", exact: true })).toBeVisible();

  // Sources are collapsible drawers, so filter to reveal the Memory category.
  await page.getByPlaceholder("Filter by name, package, or category").fill("Memory");
  const memoryRow = page.locator("li", { hasText: /^Memory/ }).first();
  await expect(memoryRow).toBeVisible();

  // Toggle Memory off via its checkbox. The checkbox is React-controlled
  // (DOM state only flips after the API resolves), so click + assertion
  // instead of .uncheck()/.check().
  const memoryToggle = memoryRow.locator('input[type="checkbox"]');
  await expect(memoryToggle).toBeChecked();
  await memoryToggle.click();
  await expect(memoryToggle).not.toBeChecked();

  // API now reflects the change.
  const after = await request.get("/api/v1/builtin-tools");
  expect(after.ok()).toBeTruthy();
  const rows = (await after.json()) as Array<{ category: string; enabled: boolean }>;
  const mem = rows.find((r) => r.category === "Memory");
  expect(mem?.enabled).toBe(false);

  // Re-enable to leave the world the way we found it.
  await memoryToggle.click();
  await expect(memoryToggle).toBeChecked();
});

test("disabling a category hides its tools from /api/v1/tools (agent permission feed)", async ({ request }) => {
  // Snapshot the tool list before.
  const before = await request.get("/api/v1/tools");
  expect(before.ok()).toBeTruthy();
  const beforeTools = (await before.json()) as Array<{ name: string; category?: string }>;
  const webBefore = beforeTools.filter((t) => t.category === "Web");
  expect(webBefore.length).toBeGreaterThan(0);

  // Disable Web.
  const patch = await request.patch("/api/v1/builtin-tools", {
    data: { category: "Web", enabled: false },
  });
  expect(patch.ok()).toBeTruthy();

  try {
    const after = await request.get("/api/v1/tools");
    expect(after.ok()).toBeTruthy();
    const afterTools = (await after.json()) as Array<{ name: string; category?: string }>;
    expect(afterTools.filter((t) => t.category === "Web")).toEqual([]);
  } finally {
    // Always re-enable so later tests / the dev environment aren't left broken.
    await request.patch("/api/v1/builtin-tools", {
      data: { category: "Web", enabled: true },
    });
  }
});

test("/api/v1/builtin-tools rejects unknown categories", async ({ request }) => {
  const r = await request.patch("/api/v1/builtin-tools", {
    data: { category: "NotARealCategory", enabled: false },
  });
  expect(r.status()).toBe(400);
});
