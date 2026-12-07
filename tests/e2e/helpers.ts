import type { APIRequestContext, Page } from "@playwright/test";

/** Seed a mock model + agent via the public API so the app skips the
 *  first-run setup wizard. Returns the agent id. */
export async function seedMockAgent(request: APIRequestContext): Promise<{ model: string; agent: string }> {
  const modelName = "e2e-mock";
  const agentName = "E2E Mock";

  // Idempotent: upsertModelConfig uses name as the key.
  const modelRes = await request.post("/api/v1/models", {
    data: {
      name: modelName,
      provider: "mock",
      model_id: "mock-1",
      // Scripted mock replies need little output headroom; keep chat input available.
      params: { max_tokens: 1_024 },
      is_default: true,
    },
  });
  if (!modelRes.ok()) {
    throw new Error(`seed model failed: ${modelRes.status()} ${await modelRes.text()}`);
  }

  // Look up existing agents first so re-runs don't create duplicates.
  const list = await request.get("/api/v1/agents");
  if (list.ok()) {
    const existing = (await list.json()) as Array<{ id: string; name: string }>;
    const hit = existing.find((a) => a.name === agentName);
    if (hit) {
      const restore = await request.put(`/api/v1/agents/${encodeURIComponent(hit.id)}`, {
        data: { is_default: true, model_config_name: modelName },
      });
      if (!restore.ok()) {
        throw new Error(`restore mock agent failed: ${restore.status()} ${await restore.text()}`);
      }
      await dismissVersionAdoption(request);
      return { model: modelName, agent: hit.id };
    }
  }

  const agentRes = await request.post("/api/v1/agents", {
    data: {
      name: agentName,
      identity: "A deterministic test agent backed by the mock provider.",
      instructions: "Respond exactly as the user's MOCK: directives instruct.",
      tools: [],
      model_config_name: modelName,
      is_default: true,
    },
  });
  if (!agentRes.ok()) {
    throw new Error(`seed agent failed: ${agentRes.status()} ${await agentRes.text()}`);
  }
  const body = (await agentRes.json()) as { id: string };
  await dismissVersionAdoption(request);
  return { model: modelName, agent: body.id };
}

async function dismissVersionAdoption(request: APIRequestContext): Promise<void> {
  const response = await request.post("/api/v1/lifecycle/adoption", {
    data: { action: "dismiss" },
  });
  if (!response.ok()) {
    throw new Error(`dismiss version adoption failed: ${response.status()} ${await response.text()}`);
  }
  const state = (await response.json()) as { status?: string };
  if (state.status !== "dismissed") {
    throw new Error(`dismiss version adoption returned status=${state.status ?? "unknown"}`);
  }
  const persisted = await request.get("/api/v1/lifecycle/adoption");
  const persistedState = (await persisted.json()) as { status?: string };
  if (!persisted.ok() || persistedState.status !== "dismissed") {
    throw new Error(`dismiss version adoption did not persist status=${persistedState.status ?? "unknown"}`);
  }
}

// BootScreen (components/ui/BootScreen.tsx) overlays the whole app at
// z-[70] until an agent is picked AND prefetch settles, intercepting
// clicks on the header menu button. `toBeVisible()` on the chat input
// passes while the overlay is still mounted because the placeholder
// lives below it in the DOM. Click the default agent tile (the tile is
// labelled `Open <agent name>` during the `pick` phase) and wait until
// the overlay actually unmounts before driving the UI in tests that
// click headers, menus, or modals.
export async function waitForAppReady(page: Page, timeout = 30_000): Promise<void> {
  const overlay = page.getByTestId("boot-screen");
  if (await overlay.isVisible().catch(() => false)) {
    const phaseTile = overlay.locator('button[aria-label^="Open "], button[aria-label^="Opening "]').first();
    const phase = await Promise.race([
      phaseTile.waitFor({ state: "visible", timeout }).then(() => "tile" as const),
      overlay.waitFor({ state: "detached", timeout }).then(() => "done" as const),
    ]);
    if (phase === "tile") {
      const openingTile = overlay.locator('button[aria-label^="Opening "]').first();
      if (!(await openingTile.isVisible().catch(() => false))) {
        await overlay.locator('button[aria-label^="Open "]').first().click({ timeout });
      }
    }
  }
  await overlay.waitFor({ state: "detached", timeout });
}

// Dismiss the floating banners that overlay the top of the chat
// surface. The crypto-fallback banner (`absolute` left/right, z-30,
// `top: calc(3rem + safe-top)`) and the OS-notification banner
// (`absolute top-9 z-30`) both sit right where the Settings/Tools
// sub-tab strips render, so without dismissing them, clicks on tabs
// like "Credentials" or "Packages" fail under headless chromium
// (which reports Notification.permission === "denied"). Mobile-Safari
// happens to pass because `Notification === undefined` in that
// engine, which is why the failure is project-specific.
//
// Call this in test.beforeEach BEFORE `page.goto("/")` so the keys
// are seeded on the target origin before React mounts.
export async function dismissOverlayBanners(page: Page): Promise<void> {
  await page.addInitScript(() => {
    try {
      localStorage.setItem("jarela:crypto-fallback-banner-dismissed", "1");
      localStorage.setItem("jarela:notif-banner-dismissed", "1");
    } catch {
      /* sandboxed origin — banner stays, individual specs deal with it */
    }
  });
}

export async function enableFullExperienceMode(page: Page): Promise<void> {
  await page.addInitScript(() => {
    try {
      localStorage.setItem("jarela.experience.mode", "full");
    } catch {
      /* sandboxed origin */
    }
  });
}

export async function enableEssentialExperienceMode(page: Page): Promise<void> {
  await page.addInitScript(() => {
    try {
      localStorage.setItem("jarela.experience.mode", "essential");
    } catch {
      /* sandboxed origin */
    }
  });
}
