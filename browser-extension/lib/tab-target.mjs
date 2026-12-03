// Resolves which tab the agent targets. A live active-tab query flips to the
// popup, side panel or an SSO pop-out, so a user PIN wins, then the tracked
// foreground tab, then a fallback ladder. chrome.* is injected as deps.

export const STORAGE_KEY = "jarelaPinnedTab";

// Schemes that reject executeScript or have nothing to drive (about:blank included).
const UNUSABLE_SCHEMES = ["chrome:", "chrome-extension:", "edge:", "about:", "devtools:", "view-source:"];

export function isUsableUrl(url) {
  if (typeof url !== "string" || url.length === 0) return false;
  try {
    return !UNUSABLE_SCHEMES.includes(new URL(url).protocol);
  } catch {
    return false;
  }
}

export function hostOf(url) {
  if (typeof url !== "string") return "";
  try { return new URL(url).hostname; } catch { return ""; }
}

// The app itself is never a target; the SW supplies `deps.isAppTabUrl`.
export function isAppTab(deps, url) {
  try {
    return typeof deps?.isAppTabUrl === "function" && deps.isAppTabUrl(url) === true;
  } catch {
    return false;
  }
}

function isTargetableTab(deps, tab) {
  return !!tab && isUsableUrl(tab.url) && !isAppTab(deps, tab.url);
}

const str = (v) => (typeof v === "string" ? v : "");

export async function getPinnedTab(storage) {
  const raw = await storage.get(STORAGE_KEY);
  const v = raw?.[STORAGE_KEY];
  if (!v || typeof v !== "object") return null;
  if (typeof v.tabId !== "number" || v.tabId <= 0) return null;
  return {
    tabId: v.tabId,
    url: str(v.url),
    title: str(v.title),
    host: str(v.host),
    pinnedAt: typeof v.pinnedAt === "number" ? v.pinnedAt : 0,
  };
}

export async function setPinnedTab(storage, tab) {
  if (!tab || typeof tab.id !== "number") {
    throw new Error("pin: invalid tab");
  }
  const value = {
    tabId: tab.id,
    url: str(tab.url),
    title: str(tab.title),
    host: hostOf(tab.url),
    pinnedAt: Date.now(),
  };
  await storage.set({ [STORAGE_KEY]: value });
  return value;
}

export async function clearPinnedTab(storage) {
  await storage.set({ [STORAGE_KEY]: null });
}

// Higher = better: +100 active, +50 last-focused window, +20 http(s).
function scoreTab(deps, tab) {
  if (!isTargetableTab(deps, tab)) return -Infinity;
  let s = 0;
  if (tab.active) s += 100;
  if (tab.lastFocusedWindow) s += 50;
  if (["https:", "http:"].includes(new URL(tab.url).protocol)) s += 20;
  return s;
}

function bestTab(deps, tabs, extra = {}) {
  const scored = (tabs || [])
    .map((t) => ({ tab: t, score: scoreTab(deps, { ...t, ...extra }) }))
    .filter((x) => Number.isFinite(x.score))
    .sort((a, b) => b.score - a.score);
  return scored[0]?.tab ?? null;
}

// Last-focused window first, then any usable tab anywhere.
export async function findFallbackTab(deps) {
  const lastFocused = await deps.queryTabs({ lastFocusedWindow: true });
  return bestTab(deps, lastFocused, { lastFocusedWindow: true })
    ?? bestTab(deps, await deps.queryTabs({}));
}

/** @returns {Promise<{tab: object, source: "pinned" | "foreground" | "active" | "fallback"} | {tab: null, source: "none", reason: string}>} */
export async function resolveTargetTab(deps) {
  // A pin does not need to be active or focused — that is the point of pinning.
  const pin = await getPinnedTab(deps.storage);
  if (pin) {
    try {
      const tab = await deps.getTab(pin.tabId);
      if (tab && isTargetableTab(deps, tab)) {
        return { tab, source: "pinned" };
      }
      if (tab && isUsableUrl(tab.url)) {
        // Pinned tab landed on the app itself: release the pin and keep looking.
        await clearPinnedTab(deps.storage);
      } else if (tab) {
        // Navigated somewhere unusable: say so instead of silently retargeting.
        return { tab: null, source: "none", reason: `pinned tab navigated to ${tab.url || "unusable URL"}` };
      }
    } catch {
      // Tab was closed — fall through to clearing the pin + fallback.
    }
    await clearPinnedTab(deps.storage);
  }

  if (typeof deps.getForegroundTab === "function") {
    try {
      const fg = await deps.getForegroundTab();
      if (fg && fg.tabId) {
        const tab = await deps.getTab(fg.tabId);
        if (tab && isTargetableTab(deps, tab)) {
          return { tab, source: "foreground" };
        }
      }
    } catch {
      // Tab gone — fall through to live query.
    }
  }

  const fallback = await findFallbackTab(deps);
  if (fallback) return { tab: fallback, source: fallback.active ? "active" : "fallback" };

  return {
    tab: null,
    source: "none",
    reason: "no usable browser tab found (open an http/https page and retry)",
  };
}
