// Remembers the last usable content tab the user focused, so the agent can
// target it after focus moves to the popup, side panel or another window.

import { hostOf, isUsableUrl } from "./tab-target.mjs";

export const FOREGROUND_STORAGE_KEY = "jarelaForegroundTab";

const str = (v) => (typeof v === "string" ? v : "");
const num = (v) => (typeof v === "number" ? v : 0);

export async function getForegroundTab(storage) {
  const raw = await storage.get(FOREGROUND_STORAGE_KEY);
  const v = raw?.[FOREGROUND_STORAGE_KEY];
  if (!v || typeof v !== "object") return null;
  if (typeof v.tabId !== "number" || v.tabId <= 0) return null;
  return {
    tabId: v.tabId,
    windowId: num(v.windowId),
    url: str(v.url),
    title: str(v.title),
    host: str(v.host),
    recordedAt: num(v.recordedAt),
  };
}

export async function clearForegroundTab(storage) {
  await storage.set({ [FOREGROUND_STORAGE_KEY]: null });
}

// Only real content pages are recorded — never chrome://, extension pages,
// blank tabs, or the app itself (the surface the user is talking to us in).
export async function recordForegroundTab(storage, tab, isAppTabUrl) {
  if (!tab || typeof tab.id !== "number") return false;
  if (!isUsableUrl(tab.url)) return false;
  if (typeof isAppTabUrl === "function" && isAppTabUrl(tab.url)) return false;
  await storage.set({
    [FOREGROUND_STORAGE_KEY]: {
      tabId: tab.id,
      windowId: num(tab.windowId),
      url: tab.url,
      title: str(tab.title),
      host: hostOf(tab.url),
      recordedAt: Date.now(),
    },
  });
  return true;
}

// Ambient-surroundings push body (ADR-0082): metadata only, never page content.
export function buildForegroundPushPayload(fg) {
  if (!fg || typeof fg.url !== "string" || !isUsableUrl(fg.url)) return null;
  return {
    url: fg.url,
    title: str(fg.title),
    host: typeof fg.host === "string" ? fg.host : hostOf(fg.url),
    ...(typeof fg.tabId === "number" && fg.tabId > 0 ? { tab_id: fg.tabId } : {}),
    ...(typeof fg.recordedAt === "number" && fg.recordedAt > 0 ? { recorded_at: fg.recordedAt } : {}),
  };
}

const record = (deps, tab) => recordForegroundTab(deps.storage, tab, deps.isAppTabUrl);

async function recordFirst(deps, queries) {
  for (const query of queries) {
    for (const tab of (await deps.queryTabs(query)) || []) {
      if (await record(deps, tab)) return tab;
    }
  }
  return null;
}

/** chrome.tabs.onActivated: record the activated tab. */
export async function handleTabActivated(deps, { tabId }) {
  if (typeof tabId !== "number") return false;
  try {
    return await record(deps, await deps.getTab(tabId));
  } catch {
    return false;
  }
}

/** chrome.tabs.onUpdated: an *active* tab finishing a load or changing URL. */
export async function handleTabUpdated(deps, tabId, changeInfo, tab) {
  if (!tab || !tab.active) return false;
  if (changeInfo?.status !== "complete" && typeof changeInfo?.url !== "string") return false;
  return await record(deps, tab);
}

/** chrome.windows.onFocusChanged: record the newly focused window's active tab. */
export async function handleWindowFocused(deps, windowId) {
  if (typeof windowId !== "number") return false;
  if (windowId < 0) return false; // WINDOW_ID_NONE = -1
  try {
    const tab = (await deps.queryTabs({ active: true, windowId }))?.[0];
    if (!tab) return false;
    return await record(deps, tab);
  } catch {
    return false;
  }
}

/** SW startup / install: seed from the active tab so the tracker isn't empty. */
export async function seedForegroundTab(deps) {
  try {
    return Boolean(await recordFirst(deps, [{ active: true, lastFocusedWindow: true }, { active: true }]));
  } catch {
    return false;
  }
}

export async function recordSidePanelCurrentTab(deps) {
  try {
    if (typeof deps.getPinnedTab === "function") {
      const pin = await deps.getPinnedTab();
      if (pin?.tabId) return { recorded: false, reason: "pinned" };
    }
    const tab = await recordFirst(deps, [
      { active: true, currentWindow: true },
      { active: true, lastFocusedWindow: true },
    ]);
    if (tab) return { recorded: true, tabId: tab.id };
  } catch {
    // Best-effort: tab/window events still keep the tracker fresh.
  }
  return { recorded: false, reason: "no usable current tab" };
}

/** chrome.tabs.onRemoved: forget the tracked tab if it went away. */
export async function handleTabRemoved(deps, tabId) {
  const fg = await getForegroundTab(deps.storage);
  if (fg && fg.tabId === tabId) {
    await clearForegroundTab(deps.storage);
    return true;
  }
  return false;
}
