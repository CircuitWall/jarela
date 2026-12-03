// Service worker: health heartbeat + toolbar icon, message router, form
// capture, cookie passthrough, ambient surroundings, the fill/rewrite menu,
// and the browser-control long-poll loop. MV3 kills idle workers after ~30s;
// chrome.alarms revive it and each tick re-evaluates from a fresh fetch.
import {
  FORM_SUBMISSION_CAPTURE_KEY, FORM_SUBMISSION_CAPTURE_ORIGINS, SELECTED_AGENT_STORAGE_KEY, STORAGE_KEY, DEFAULT_CONFIG,
  parseConfig, loadStoredConfig, getSelectedAgentId, probeHealth, buildBase, captureUrl, extensionTurnUrl,
  extensionAgentsUrl, formSubmissionUrl, allowedSitesUrl, allowedSiteHostUrl, browserPollUrl, browserResultUrl,
  browserProgressUrl, browserForegroundUrl,
} from "./lib/config.mjs";
import { BRAND } from "./lib/brand.mjs";
import { cropBitmapToBase64 } from "./lib/helpers.mjs";
import { dispatchCommand, selfTabRefusal } from "./lib/browser-control.mjs";
import { gateCommand, setApproval } from "./lib/approvals.mjs";
import { classifyCommandRisk } from "./lib/command-risk.mjs";
import { resolveTargetTab, getPinnedTab, setPinnedTab, clearPinnedTab, isUsableUrl, hostOf } from "./lib/tab-target.mjs";
import {
  getForegroundTab, buildForegroundPushPayload, handleTabActivated, handleTabUpdated, handleWindowFocused,
  handleTabRemoved, seedForegroundTab, recordSidePanelCurrentTab,
} from "./lib/foreground-tab.mjs";
import {
  copyTextToClipboard, captureField, clearFillTarget, getFillContext, fillFocusedField, showFillSpinner, hideFillSpinner,
} from "./lib/form-editing.mjs";

const ALARM_NAME = "jarela-health";
const BROWSER_POLL_ALARM_NAME = "jarela-browser-poll";
const HEALTH_INTERVAL_MIN = 0.25; // 15s
const KEEPALIVE_PORT_NAME = "jarela-keepalive";
const SIDEPANEL_PORT_NAME = "jarela-sidepanel";
const FORM_SUBMISSION_SCRIPT_ID = "jarela-form-submission-capture";
const OFFSCREEN_URL = "offscreen.html";
const MENU_OPEN = "jarela-open";
const COOKIE_DEBOUNCE_MS = 500;
const FOREGROUND_PUSH_DEBOUNCE_MS = 500;
const APPROVAL_TIMEOUT_MS = 60_000;
// Bump with BROWSER_PROTOCOL_VERSION in lib/api/browser-control.ts. Reported on
// every poll so the app can tell a stale worker from a genuine defect.
const BROWSER_PROTOCOL_VERSION = 3;
const SELF_TAB_PIN_ERROR = "that tab is the Jarela app itself — pick a regular page";
const REWRITE_PRESETS = [
  { key: "neutral", label: "Improve clarity", direction: "Rewrite the selected text to improve clarity while preserving meaning." },
  { key: "concise", label: "Make it concise", direction: "Rewrite the selected text to be concise while preserving meaning." },
  { key: "formal", label: "Make it formal", direction: "Rewrite the selected text in a formal, polished tone while preserving meaning." },
  { key: "friendly", label: "Make it friendly", direction: "Rewrite the selected text in a friendly, approachable tone while preserving meaning." },
  { key: "technical", label: "Make it technical", direction: "Rewrite the selected text with technical precision and explicit details while preserving meaning." },
];

const storage = chrome.storage.local;
let currentConfig = { ...DEFAULT_CONFIG };
let currentAgentIconKey = "auto"; // auto | blue | white
let lastHealthy = false;
let sidePanelPorts = 0; // ambient surroundings are pushed only while > 0

const getTab = (id) => chrome.tabs.get(id);
const queryTabs = (q) => chrome.tabs.query(q);
const readPin = () => getPinnedTab(storage);
const readForeground = () => getForegroundTab(storage);
const activeTab = async () => (await queryTabs({ active: true, currentWindow: true }))[0];
const foregroundTrackerDeps = { storage, getTab, queryTabs, isAppTabUrl: isAppUrl };
// The resolver consults the foreground tracker before a live query, so the
// popup stealing focus no longer retargets the agent.
const tabTargetDeps = { ...foregroundTrackerDeps, getForegroundTab: readForeground };
const chromeDeps = {
  queryTabs,
  resolveTargetTab: () => resolveTargetTab(tabTargetDeps),
  getPinnedTab: readPin,
  getForegroundTab: readForeground,
  getLastFocusedWindow: () => chrome.windows.getLastFocused(),
  updateTab: (opts) => chrome.tabs.update(opts.tabId, { url: opts.url }),
  activateTab: (tabId) => chrome.tabs.update(tabId, { active: true }),
  focusWindow: (windowId) => chrome.windows.update(windowId, { focused: true }),
  executeScript: (opts) => chrome.scripting.executeScript(opts),
  captureVisibleTab: captureVisibleTabDep,
  waitTabLoaded,
  isAppTabUrl: isAppUrl,
  getTab,
  goBack: (id) => chrome.tabs.goBack(id),
  goForward: (id) => chrome.tabs.goForward(id),
  reloadTab: (id) => chrome.tabs.reload(id),
  cropPngBase64: cropBase64Image,
  reportProgress: postCommandProgress,
};

async function loadConfig() {
  currentConfig = await loadStoredConfig(storage);
  return currentConfig;
}

// The app tab is never a browser-control target, capture target, or ambient
// foreground context: it is the surface the user is talking to us in.
function isAppUrl(url) {
  try {
    return typeof url === "string" && url.length > 0 && new URL(url).origin === buildBase(currentConfig);
  } catch {
    return false;
  }
}

const jsonInit = (method, payload) => ({ method, headers: { "content-type": "application/json" }, body: JSON.stringify(payload) });

async function fetchJson(url, init) {
  const res = await fetch(url, init);
  const text = await res.text();
  let json;
  try { json = JSON.parse(text); } catch { json = { error: text }; }
  return { ok: res.ok, status: res.status, body: json };
}

const postJson = (url, payload) => fetchJson(url, jsonInit("POST", payload));
const getJson = (url) => fetchJson(url, { method: "GET", headers: { accept: "application/json" } });

async function notify(title, message, ok = true) {
  const iconUrl = ok ? "icons/icon-128.png" : "icons/icon-128-disabled.png";
  try {
    await chrome.notifications.create({ type: "basic", iconUrl, title, message, priority: 1 });
  } catch {
    // Notifications are best-effort.
  }
}

async function ensureContextMenus() {
  try {
    await chrome.contextMenus.removeAll();
  } catch {
    // Ignore cleanup errors.
  }
  try {
    await chrome.contextMenus.create({
      id: MENU_OPEN,
      title: `${BRAND.name}: fill or rewrite…`,
      contexts: ["editable", "selection"],
    });
  } catch (err) {
    console.warn("[jarela] failed to create context menu:", err);
  }
}

// ==== Automatic form-submission capture (opt-in, needs all-sites access).

const hasAllSitesAccess = () => chrome.permissions.contains({ origins: FORM_SUBMISSION_CAPTURE_ORIGINS });
const setCaptureFlag = (enabled) => storage.set({ [FORM_SUBMISSION_CAPTURE_KEY]: enabled });
const isFormCaptureEnabled = async () => (await storage.get(FORM_SUBMISSION_CAPTURE_KEY))?.[FORM_SUBMISSION_CAPTURE_KEY] === true;
const registeredCaptureScripts = () => chrome.scripting.getRegisteredContentScripts({ ids: [FORM_SUBMISSION_SCRIPT_ID] });

async function unregisterFormSubmissionCapture() {
  if ((await registeredCaptureScripts()).length > 0) {
    await chrome.scripting.unregisterContentScripts({ ids: [FORM_SUBMISSION_SCRIPT_ID] });
  }
}

async function registerFormSubmissionCapture() {
  if (!(await hasAllSitesAccess())) throw new Error("All-sites host permission is required for automatic form capture.");
  if ((await registeredCaptureScripts()).length === 0) {
    await chrome.scripting.registerContentScripts([{
      id: FORM_SUBMISSION_SCRIPT_ID,
      matches: FORM_SUBMISSION_CAPTURE_ORIGINS,
      js: ["form-submission.js"],
      runAt: "document_start",
      persistAcrossSessions: true,
    }]);
  }
}

async function runInCaptureTabs(injection, verb) {
  for (const tab of await queryTabs({ url: FORM_SUBMISSION_CAPTURE_ORIGINS })) {
    if (typeof tab.id !== "number") continue;
    try {
      await chrome.scripting.executeScript({ target: { tabId: tab.id }, ...injection });
    } catch (err) {
      console.warn(`[jarela] could not ${verb} form capture in an open tab:`, err);
    }
  }
}

const injectFormSubmissionCaptureIntoOpenTabs = () => runInCaptureTabs({ files: ["form-submission.js"] }, "enable");

async function stopFormSubmissionCaptureInOpenTabs() {
  if (!(await hasAllSitesAccess())) return;
  await runInCaptureTabs({ func: () => globalThis.__jarelaFormSubmissionCaptureStop?.() }, "stop");
}

async function disableFormSubmissionCapture(clearFlag) {
  if (clearFlag) await setCaptureFlag(false);
  await stopFormSubmissionCaptureInOpenTabs();
  await unregisterFormSubmissionCapture();
}

async function setFormSubmissionCapture(enabled) {
  if (!enabled) {
    await disableFormSubmissionCapture(true);
  } else {
    try {
      await registerFormSubmissionCapture();
      await setCaptureFlag(true);
      await injectFormSubmissionCaptureIntoOpenTabs();
    } catch (err) {
      const warn = (what) => (cleanupError) => console.warn(`[jarela] failed to ${what}:`, cleanupError);
      await setCaptureFlag(false).catch(warn("clear form-capture setting"));
      await stopFormSubmissionCaptureInOpenTabs().catch(warn("stop open-tab form capture"));
      await unregisterFormSubmissionCapture().catch(warn("unregister form capture"));
      throw err;
    }
  }
  return { ok: true, status: 200, body: { enabled } };
}

async function restoreFormSubmissionCapture() {
  if (!(await isFormCaptureEnabled())) return disableFormSubmissionCapture(false);
  if (!(await hasAllSitesAccess())) return disableFormSubmissionCapture(true);
  await registerFormSubmissionCapture();
  await injectFormSubmissionCaptureIntoOpenTabs();
}

// ==== Health heartbeat + toolbar icon.

chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== "local" || !changes[STORAGE_KEY]) return;
  currentConfig = parseConfig(changes[STORAGE_KEY].newValue);
  void tickHealth(); // so the icon reflects the new target immediately
});

function normalizeAgentIconKey(raw) {
  const v = typeof raw === "string" ? raw.trim().toLowerCase() : null;
  return ["blue", "white", "auto"].includes(v) ? v : null;
}

async function detectPrefersDarkFromActiveTab() {
  try {
    const tab = await activeTab();
    if (!tab?.id) return false;
    const [{ result }] = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: () => Boolean(globalThis.matchMedia?.("(prefers-color-scheme: dark)")?.matches),
    });
    return Boolean(result);
  } catch {
    return false;
  }
}

function pickIconStem(prefersDark) {
  if (currentAgentIconKey === "auto") return prefersDark ? "icon-white" : "icon";
  return currentAgentIconKey === "white" ? "icon-white" : "icon";
}

async function applyAgentIconHintFromBody(body) {
  const key = normalizeAgentIconKey(body?.agent_icon_key);
  if (!key) return;
  currentAgentIconKey = key;
  await applyHealthState(lastHealthy);
}

const checkHealth = async () => (await probeHealth(currentConfig)).ok;

async function applyHealthState(healthy) {
  const wasHealthy = lastHealthy;
  lastHealthy = healthy;
  const stem = pickIconStem(await detectPrefersDarkFromActiveTab());
  const suffix = healthy ? "" : "-disabled";
  const path = {};
  for (const size of [16, 32, 128]) path[size] = `icons/${stem}-${size}${suffix}.png`;
  await chrome.action.setIcon({ path });
  const where = buildBase(currentConfig);
  await chrome.action.setTitle({
    title: healthy
      ? `Capture an element to ${BRAND.name} (${where})`
      : `${BRAND.name} isn't reachable at ${where} — click to open settings`,
  });
  if (healthy && !wasHealthy) resumeBrowserPollLoop();
}

async function tickHealth() {
  await loadConfig();
  const ok = await checkHealth();
  await applyHealthState(ok);
  if (ok) void refreshAllowedSites(); // the cookie watcher rides the heartbeat
}

// ==== Cookie passthrough: each heartbeat refreshes the allow-listed hosts; cookie
// changes on them are debounced per host and the full cookie set is PUT to
// /api/v1/allowed-sites/<host>. Requires per-host optional host permission.

const allowedHosts = new Set();
const cookiePushTimers = new Map();

async function refreshAllowedSites() {
  try {
    const res = await getJson(allowedSitesUrl(currentConfig));
    if (!res.ok || !Array.isArray(res.body?.sites)) return;
    allowedHosts.clear();
    for (const site of res.body.sites) {
      if (site && typeof site.hostname === "string") allowedHosts.add(site.hostname.toLowerCase());
    }
  } catch {
    // Server unreachable — keep the previous cache; the next tick retries.
  }
}

// Suffix-match like the server: `foo.bar.example.com` matches `example.com`
// but not `notexample.com`. Returns the canonical allow-list entry.
function matchAllowedHost(cookieDomain) {
  if (typeof cookieDomain !== "string") return null;
  const d = cookieDomain.replace(/^\./, "").toLowerCase();
  if (!d) return null;
  if (allowedHosts.has(d)) return d;
  for (const host of allowedHosts) {
    if (d.endsWith("." + host)) return host;
  }
  return null;
}

async function hasCookieAccess(host) {
  try {
    return await chrome.permissions.contains({ origins: [`https://${host}/*`, `http://${host}/*`] });
  } catch {
    return false;
  }
}

async function pushCookiesForHost(host) {
  // Without host permission getAll returns nothing, which would clobber the
  // server's blob with an empty array — so gate on the permission first.
  if (!(await hasCookieAccess(host))) return;
  let cookies;
  try {
    cookies = await chrome.cookies.getAll({ domain: host });
  } catch {
    return;
  }
  const payload = {
    cookies: (cookies ?? []).map(({ name, value, domain, path, secure, httpOnly, expirationDate }) => ({
      name, value, domain, path, secure, httpOnly,
      ...(typeof expirationDate === "number" ? { expirationDate } : {}),
    })),
  };
  try {
    // Non-2xx (e.g. a host removed since the last refresh) is benign.
    await fetch(allowedSiteHostUrl(currentConfig, host), jsonInit("PUT", payload));
  } catch {
    // Server unreachable; the next cookie change will retry.
  }
}

function scheduleCookiePush(host) {
  clearTimeout(cookiePushTimers.get(host));
  cookiePushTimers.set(host, setTimeout(() => {
    cookiePushTimers.delete(host);
    void pushCookiesForHost(host);
  }, COOKIE_DEBOUNCE_MS));
}

chrome.cookies?.onChanged?.addListener((change) => {
  const matched = change?.cookie ? matchAllowedHost(change.cookie.domain) : null;
  if (matched) scheduleCookiePush(matched);
});

// ==== Keep-alive: the offscreen document holds a port open so the long-poll loop
// survives idle termination; after Chrome's hard 5-minute recycle it reconnects.

async function ensureKeepAliveOffscreen() {
  if (!chrome.offscreen?.createDocument) return;
  try {
    if (typeof chrome.offscreen.hasDocument === "function" && await chrome.offscreen.hasDocument()) return;
  } catch {
    // Fall through and let createDocument's own dedupe error guard us.
  }
  try {
    await chrome.offscreen.createDocument({
      url: OFFSCREEN_URL,
      reasons: ["BLOBS"],
      justification:
        "Hold a long-lived port to the service worker so the browser-control long-poll loop survives MV3 SW idle termination.",
    });
  } catch (err) {
    // Benign race when onInstalled and onStartup both fire on a fresh install.
    const msg = err instanceof Error ? err.message : String(err);
    if (!/single offscreen document/i.test(msg)) {
      console.warn("[jarela] failed to create keep-alive offscreen doc:", err);
    }
  }
}

chrome.runtime.onConnect.addListener((port) => {
  if (port.name === SIDEPANEL_PORT_NAME) {
    // The panel holds this port exactly while open, bounding ambient pushes (ADR-0082).
    sidePanelPorts += 1;
    scheduleForegroundPush();
    port.onDisconnect.addListener(() => {
      void chrome.runtime.lastError;
      sidePanelPorts = Math.max(0, sidePanelPorts - 1);
      if (sidePanelPorts === 0) void retractForegroundTab();
    });
    return;
  }
  if (port.name !== KEEPALIVE_PORT_NAME) return;
  // The port's existence is what keeps the SW alive; nothing is sent on it.
  port.onDisconnect.addListener(() => {
    void chrome.runtime.lastError;
  });
});

function onLifecycle() {
  chrome.alarms.create(ALARM_NAME, { periodInMinutes: HEALTH_INTERVAL_MIN });
  void ensureContextMenus();
  void ensureKeepAliveOffscreen();
  void tickHealth();
  void restoreFormSubmissionCapture().catch((err) => {
    console.warn("[jarela] failed to restore automatic form capture:", err);
  });
  void seedForegroundTab(foregroundTrackerDeps);
  // Revival alarm for the poll loop: 0.5 min is the MV3 minimum, inside the
  // server's 35s liveness window.
  chrome.alarms.create(BROWSER_POLL_ALARM_NAME, { periodInMinutes: 0.5 });
  resumeBrowserPollLoop();
}
chrome.runtime.onInstalled.addListener(onLifecycle);
chrome.runtime.onStartup.addListener(onLifecycle);

chrome.permissions.onRemoved.addListener(() => {
  void restoreFormSubmissionCapture().catch((err) => {
    console.warn("[jarela] failed to reconcile form-capture permissions:", err);
  });
});

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === ALARM_NAME) void tickHealth();
  if (alarm.name === BROWSER_POLL_ALARM_NAME) void resumeBrowserPollLoop();
});

// ==== Tab events: icon refresh, foreground tracking, pin invalidation.

chrome.tabs.onActivated.addListener((info) => {
  void applyHealthState(lastHealthy);
  void handleTabActivated(foregroundTrackerDeps, info).then(scheduleForegroundPushIf);
  resumeBrowserPollLoop(); // the SW just woke anyway; let the server see us sooner
});

// Release a closed or undrivable pin with a notification, so the popup never
// shows a stale pin.
async function releasePin(tabId, keep, explain) {
  const pin = await readPin();
  if (!pin || pin.tabId !== tabId || keep) return;
  await clearPinnedTab(storage);
  void notify(`${BRAND.name} pin released`, explain(pin.title || pin.url || "the pinned tab"));
}

chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  if (changeInfo.status === "complete") void applyHealthState(lastHealthy);
  void handleTabUpdated(foregroundTrackerDeps, tabId, changeInfo, tab).then(scheduleForegroundPushIf);
  if (!changeInfo.url) return;
  const keep = isUsableUrl(changeInfo.url) && !isAppUrl(changeInfo.url);
  releasePin(tabId, keep, (label) =>
    `${label} navigated to a page the agent can't drive (${changeInfo.url}). Pin a different tab if you want the agent to continue.`,
  ).catch((err) => console.warn("[jarela] failed to auto-clear pinned tab on nav:", err));
});

// Window focus is the signal that catches alt-tabbing back from the app window.
chrome.windows.onFocusChanged.addListener((windowId) => {
  void handleWindowFocused(foregroundTrackerDeps, windowId).then(scheduleForegroundPushIf);
  resumeBrowserPollLoop();
});

chrome.tabs.onRemoved.addListener(async (tabId) => {
  try {
    await releasePin(tabId, false, (label) =>
      `${label} was closed, so the agent is no longer locked to that tab. Pin a new one from the popup if you need it.`);
  } catch (err) {
    console.warn("[jarela] failed to auto-clear pinned tab on close:", err);
  }
  try {
    await handleTabRemoved(foregroundTrackerDeps, tabId);
  } catch (err) {
    console.warn("[jarela] failed to clear foreground tab on close:", err);
  }
});

// The picker captures page content into the app; refuse it on the app itself
// here so every entry point (toolbar, popup, message) shares the guard.
async function startPickerInTab(tabId) {
  if (typeof chrome.tabs.get === "function") {
    const tab = await getTab(tabId).catch(() => null);
    if (isAppUrl(tab?.url)) {
      const err = new Error(`the ${BRAND.name} app itself is not a capture target`);
      err.code = "jarela_self_tab";
      throw err;
    }
  }
  await chrome.scripting.executeScript({ target: { tabId }, files: ["content.js"] });
  await chrome.scripting.insertCSS({ target: { tabId }, files: ["content.css"] });
}

// ==== Ambient surroundings (ADR-0082): while the side panel is open, tell the app
// which page the user is on. URL/title/host only — never page text.

let foregroundPushTimer = null;

function scheduleForegroundPush() {
  if (sidePanelPorts <= 0) return;
  clearTimeout(foregroundPushTimer);
  foregroundPushTimer = setTimeout(() => {
    foregroundPushTimer = null;
    void pushForegroundTab();
  }, FOREGROUND_PUSH_DEBOUNCE_MS);
}

function scheduleForegroundPushIf(recorded) {
  if (recorded) scheduleForegroundPush();
}

async function pushForegroundTab() {
  if (sidePanelPorts <= 0) return;
  try {
    const payload = buildForegroundPushPayload(await readForeground());
    if (payload) await postJson(browserForegroundUrl(currentConfig), payload);
  } catch {
    // Server unreachable — the next tab event retries.
  }
}

async function retractForegroundTab() {
  try {
    await fetch(browserForegroundUrl(currentConfig), { method: "DELETE" });
  } catch {
    // Server already gone; the app's presence record expires on its own.
  }
}

// ==== Agent selection.

function agentIconKey(icon) {
  const raw = typeof icon === "string" ? icon.trim().toLowerCase() : "";
  if (raw === "bundle:white" || raw === "white") return "white";
  if (raw === "bundle:blue" || raw === "blue") return "blue";
  return null;
}

// Older servers lack /extension/agents; fall back to /api/v1/agents.
async function listAgentsCompat() {
  const primary = await getJson(extensionAgentsUrl(currentConfig));
  if (primary?.ok) return primary;
  const fallback = await getJson(`${buildBase(currentConfig)}/api/v1/agents`);
  if (!fallback?.ok) return primary;

  const agents = (Array.isArray(fallback.body) ? fallback.body : []).map((a) => ({
    id: a?.id,
    name: a?.name,
    icon: typeof a?.icon === "string" ? a.icon : null,
    icon_key: agentIconKey(a?.icon),
    is_default: Boolean(a?.is_default),
  })).filter((a) => typeof a.id === "string" && a.id.length > 0 && typeof a.name === "string");
  return {
    ok: true,
    status: 200,
    body: {
      ok: true,
      default_agent_id: agents.find((a) => a.is_default)?.id ?? null,
      agents,
      fallback_from: "v1_agents",
    },
  };
}

async function setSelectedAgentId(agentId) {
  if (typeof agentId === "string" && agentId.trim().length > 0) {
    await storage.set({ [SELECTED_AGENT_STORAGE_KEY]: agentId.trim() });
    return;
  }
  await storage.remove(SELECTED_AGENT_STORAGE_KEY);
}

async function withSelectedAgent(payload) {
  const selected = await getSelectedAgentId(storage);
  if (!selected) return payload;
  const existing = typeof payload?.agent_id === "string" ? payload.agent_id.trim() : "";
  return existing.length > 0 ? payload : { ...(payload ?? {}), agent_id: selected };
}

// ==== Fill / rewrite menu (context menu + Alt+J).

// Auto-fill (no user intent): read the field and page, draft something plausible.
const AUTO_FILL_PROMPT = [
  "Fill the focused field with text the user would plausibly put there. page_context gives you Field",
  "kind (heuristic guess) + raw HTML signals (tag, type, maxlength, label, placeholder, aria-label,",
  "host). If Field kind is missing or wrong, infer it from Host, URL, title/ headings/meta and the raw",
  "signals (gmail/outlook -> email; github pull/issue -> code review or issue comment; x/linkedin ->",
  "social post with platform length norms; jira/linear/asana -> ticket comment; banking/billing ->",
  "short factual, no smalltalk). Match that kind's conventions: search/form = bare keywords, respect",
  "maxlength; email reply = greeting + substantive body + sign-off; comment/forum = terse on-topic, no",
  "greeting; chat/social = short, no sign-off, respect length caps (e.g. <=280 for X); title/subject =",
  "one line. For long-form bodies, read the page text and write a real reply addressing the visible",
  "thread/item/form; skip chrome (nav, ads, sidebars, unrelated previews). Don't stop at a generic",
  "greeting. Write in the SAME LANGUAGE as the surrounding context, not this instruction. Only fall",
  "back to English if the context language is genuinely unclear. Return ONLY the final text to insert:",
  "no preamble, quotes, markdown fencing, or explanation.",
].join(" ");

// Custom intent: polish the user's wording into a reply that fits the context.
function buildCustomIntentFillPrompt(intent) {
  return [
    `User intent: "${intent.replace(/"/g, '\\"')}".`,
    "Polish that intent into the final text for the focused field. The intent is the message; the",
    "surrounding page is the situation (tone, language, length, greeting/sign-off). page_context gives",
    "you Field kind (heuristic guess) + raw HTML signals (tag, type, maxlength, label, placeholder,",
    "aria-label, host). If Field kind is missing or wrong, infer it from Host, URL, title/headings/meta",
    "and the raw signals (gmail/outlook -> email; github -> code review/issue comment; x/linkedin ->",
    "social post with length norms; jira/linear/asana -> ticket; banking -> short factual). Match that",
    "kind: email = greeting + sign-off; chat = terse no sign-off; comment = on-topic no greeting; search",
    "= bare keywords; short field = respect maxlength. Write in the SAME LANGUAGE as the surrounding",
    "context, not this instruction nor necessarily the intent. Only keep the intent's language when the",
    "context language is genuinely unclear. Faithfully convey the intent: no new content, no commitments",
    "or facts the user didn't ask for, no softening a refusal into agreement. You may expand a one-liner",
    "into greeting + body + sign-off when the context calls for it, but the substance stays the user's.",
    "Return ONLY the final text to insert: no preamble, quotes, markdown fencing, or explanation.",
  ].join(" ");
}

// Preset direction + optional extra direction; neither means the neutral preset.
function buildRewriteInstruction(presetKey, customDirection) {
  const base = presetKey ? REWRITE_PRESETS.find((p) => p.key === presetKey)?.direction : null;
  const custom = (customDirection || "").trim();
  if (base && custom) return `${base} Additional direction: ${custom}`;
  if (base) return base;
  if (custom) {
    return `Rewrite the selected text per this direction: ${custom}. Preserve the original meaning unless the direction explicitly changes it.`;
  }
  return REWRITE_PRESETS[0].direction;
}

async function buildWritePayload(tabId, state, choice) {
  if (state.original) {
    return withSelectedAgent({
      action: "rewrite_clipboard",
      instruction: buildRewriteInstruction(choice.presetKey, choice.intent),
      text: state.original.trim(),
    });
  }
  const ctx = await getFillContext(tabId, state.frameId, "");
  if (!ctx?.has_target) return null;
  const intent = (choice.intent || "").trim();
  return withSelectedAgent({
    action: "fill",
    instruction: intent ? buildCustomIntentFillPrompt(intent) : AUTO_FILL_PROMPT,
    url: ctx.url,
    title: ctx.title,
    text: ctx.text,
    page_context: ctx.page_context,
  });
}

async function deliverWrite(tabId, state, out, isRewrite) {
  if (!state.hasField) {
    const copied = await copyTextToClipboard(tabId, out);
    await notify(
      copied ? "Rewritten text copied" : "Rewrite complete",
      copied ? "The rewritten result is on your clipboard." : "Clipboard write failed, but the rewrite was generated.",
      copied,
    );
    return;
  }
  const applied = await fillFocusedField(tabId, state.frameId, out);
  if (applied?.ok) {
    await notify(
      isRewrite ? "Selection rewritten" : "Field filled",
      isRewrite ? "Replaced the selected text in place." : "The focused field was filled.",
    );
    return;
  }
  // The field went away between capture and write: keep the result on the clipboard.
  const copied = await copyTextToClipboard(tabId, out);
  await notify(
    copied ? "Field gone, copied instead" : "Generated but couldn't apply",
    copied
      ? "Couldn't write back to the field, so the result is on your clipboard."
      : `Couldn't insert or copy: ${applied?.reason ?? "unknown"}`,
    copied,
  );
}

// Single write path: fill vs rewrite from `state.original`, in place vs
// clipboard from `state.hasField`. state: { ok, frameId, hasField, original }.
async function runWrite(tabId, state, choice) {
  const { frameId } = state;
  const isRewrite = Boolean(state.original);
  await showFillSpinner(tabId, frameId);
  try {
    const payload = await buildWritePayload(tabId, state, choice);
    if (!payload) {
      await notify("No focused field", "Click into an input/textarea first.", false);
      return;
    }
    const apiRes = await postJson(extensionTurnUrl(currentConfig), payload);
    await applyAgentIconHintFromBody(apiRes?.body);
    if (!apiRes?.ok) {
      await notify(isRewrite ? "Rewrite failed" : "Fill failed", apiRes?.body?.error ?? `HTTP ${apiRes?.status ?? "?"}`, false);
      return;
    }
    const out = String(apiRes.body?.assistant ?? "").trim();
    if (!out) {
      await notify("Empty response", "The agent returned no content.", false);
      return;
    }
    await deliverWrite(tabId, state, out, isRewrite);
  } finally {
    await hideFillSpinner(tabId, frameId);
    if (state.hasField) await clearFillTarget(tabId, frameId);
  }
}

// Centered in-page menu (right-click is hijacked by many editors): preset
// chips (rewrite only), an optional custom direction, and the selection
// preview. Resolves to { intent, presetKey } or null on cancel.
async function promptForAction(tabId, frameId, state) {
  const presets = state.original ? REWRITE_PRESETS.map(({ key, label }) => ({ key, label })) : [];
  const [{ result } = {}] = await chrome.scripting.executeScript({
    target: typeof frameId === "number" ? { tabId, frameIds: [frameId] } : { tabId },
    // `func` is serialized into the page, so BRAND travels through `args`.
    args: [{ state, presets, brandName: BRAND.name }],
    func: ({ state, presets, brandName }) => new Promise((resolve) => {
      document.getElementById("jarela-action-menu")?.remove();
      const node = (tag, css, text) => {
        const el = document.createElement(tag);
        if (tag === "button") el.type = "button";
        if (css) el.style.cssText = css;
        if (text) el.textContent = text;
        return el;
      };
      const append = (parent, ...children) => {
        for (const child of children) parent.appendChild(child);
        return parent;
      };

      const backdrop = node("div", "position:fixed;inset:0;z-index:2147483647;background:rgba(15,23,42,0.55);"
        + "display:flex;align-items:center;justify-content:center;"
        + "font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;animation:jarela-menu-fade 120ms ease-out");
      backdrop.id = "jarela-action-menu";
      backdrop.appendChild(node("style", "", `
        @keyframes jarela-menu-fade { from { opacity: 0 } to { opacity: 1 } }
        @keyframes jarela-menu-pop { from { opacity: 0; transform: translateY(8px) scale(0.98) } to { opacity: 1; transform: none } }
      `));
      const dialog = node("div", "background:#fff;color:#0f172a;border-radius:14px;padding:18px;width:min(480px,92vw);"
        + "max-height:80vh;overflow:auto;box-shadow:0 24px 60px rgba(15,23,42,0.35), 0 2px 6px rgba(15,23,42,0.12);"
        + "display:flex;flex-direction:column;gap:12px;animation:jarela-menu-pop 140ms ease-out");

      const header = append(
        node("div", "display:flex;align-items:center;gap:10px;"),
        node("div", "width:8px;height:8px;border-radius:50%;background:#4f46e5;flex:0 0 auto;"),
        node("div", "font-size:13px;font-weight:600;color:#475569;letter-spacing:0.02em;text-transform:uppercase;", brandName),
      );
      let subheading = "Fill the focused field. Leave the box empty for auto, or describe what to say.";
      if (state.original && state.hasField) subheading = "Rewrite the selected text in place. Pick a preset, type a direction, or both.";
      else if (state.original) subheading = "Rewrite the selected text to your clipboard. Pick a preset, type a direction, or both.";
      append(dialog, header, node("div", "font-size:13px;color:#475569;line-height:1.45;", subheading));
      if (state.original) {
        const previewText = state.original.length > 240 ? `${state.original.slice(0, 240)}…` : state.original;
        dialog.appendChild(node("div", "font-size:12px;color:#475569;background:#f1f5f9;padding:8px 10px;border-radius:8px;"
          + "line-height:1.4;font-style:italic;white-space:pre-wrap;max-height:120px;overflow:auto;", `"${previewText}"`));
      }

      const textarea = node("textarea", "width:100%;box-sizing:border-box;padding:10px 12px;font-size:14px;line-height:1.45;"
        + "border:1px solid #cbd5e1;border-radius:8px;resize:vertical;min-height:80px;font-family:inherit;color:#0f172a;"
        + "background:#fff;outline:none;display:none");
      textarea.rows = 4;
      textarea.placeholder = state.original
        ? "e.g. translate to swedish, keep under 280 chars, rewrite as a bulleted list"
        : "e.g. accept the meeting, ask for a Monday slot instead";

      // Preset chips toggle; the selected preset combines with the typed text.
      let selectedPreset = null;
      const chipBtns = presets.map((p) => {
        const chip = node("button", "padding:6px 10px;font-size:12px;border-radius:999px;border:1px solid #e2e8f0;"
          + "background:#fff;color:#0f172a;cursor:pointer;font-family:inherit;"
          + "transition:background 80ms, border-color 80ms, color 80ms", p.label);
        chip.dataset.key = p.key;
        chip.addEventListener("click", () => {
          selectedPreset = selectedPreset === p.key ? null : p.key;
          paintChips();
          textarea.focus();
        });
        return chip;
      });
      function paintChips() {
        for (const b of chipBtns) {
          const isSel = b.dataset.key === selectedPreset;
          b.style.background = isSel ? "#4f46e5" : "#fff";
          b.style.color = isSel ? "#fff" : "#0f172a";
          b.style.borderColor = isSel ? "#4f46e5" : "#e2e8f0";
        }
      }
      if (presets.length) dialog.appendChild(append(node("div", "display:flex;flex-wrap:wrap;gap:6px;"), ...chipBtns));

      const customCaret = node("span", "display:inline-block;transition:transform 120ms;", "▸");
      const customToggle = append(
        node("button", "align-self:flex-start;background:transparent;border:none;padding:0;cursor:pointer;color:#4f46e5;"
          + "font-size:12px;font-weight:600;font-family:inherit;display:flex;align-items:center;gap:4px"),
        customCaret,
        node("span", "", state.original ? "Custom direction" : "Add custom direction (optional)"),
      );
      let customOpen = false;
      function setCustomOpen(open) {
        customOpen = open;
        textarea.style.display = open ? "block" : "none";
        customCaret.style.transform = open ? "rotate(90deg)" : "none";
        if (open) setTimeout(() => textarea.focus(), 0);
      }
      customToggle.addEventListener("click", () => setCustomOpen(!customOpen));
      dialog.appendChild(append(node("div", "display:flex;flex-direction:column;gap:6px;"), customToggle, textarea));

      const buttonCss = "padding:8px 14px;font-size:13px;border-radius:8px;cursor:pointer;font-family:inherit;";
      const cancel = node("button", `${buttonCss}border:1px solid #cbd5e1;background:#fff;color:#0f172a;`, "Cancel");
      const submit = node("button", `${buttonCss}border:1px solid #4f46e5;background:#4f46e5;color:#fff;font-weight:600;`,
        state.hasField ? "Apply" : "Rewrite & copy");
      dialog.appendChild(append(
        node("div", "display:flex;justify-content:space-between;align-items:center;gap:8px;"),
        node("div", "font-size:11px;color:#94a3b8;", "Esc cancels · Enter submits · Shift+Enter for newline"),
        append(node("div", "display:flex;gap:8px;"), cancel, submit),
      ));

      function cleanup(value) {
        backdrop.remove();
        document.removeEventListener("keydown", onKey, true);
        resolve(value);
      }
      function submitNow() {
        cleanup({ intent: textarea.value.trim(), presetKey: selectedPreset });
      }
      function onKey(e) {
        if (e.key === "Escape") { e.stopPropagation(); e.preventDefault(); cleanup(null); return; }
        // Enter submits anywhere; Shift+Enter keeps its newline in the textarea.
        if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
          e.stopPropagation();
          e.preventDefault();
          submitNow();
        }
      }
      cancel.addEventListener("click", () => cleanup(null));
      submit.addEventListener("click", submitNow);
      backdrop.addEventListener("click", (e) => { if (e.target === backdrop) cleanup(null); });
      document.addEventListener("keydown", onKey, true);

      backdrop.appendChild(dialog);
      document.documentElement.appendChild(backdrop);
      paintChips();
      // Collapsed by default with submit focused, so plain Enter takes the fast path.
      setCustomOpen(false);
      submit.focus();
    }),
  });
  return result ?? null;
}

// FIFO for write turns so overlapping runs never trample each other's spinner
// and fill-target markers. Capture and the dialog stay on the user gesture.
let writeQueue = Promise.resolve();
function enqueueWrite(fn) {
  const next = writeQueue.then(fn, fn);
  writeQueue = next.catch(() => {});
  return next;
}

async function openActionMenu(tabId) {
  const state = await captureField(tabId);
  if (!state?.ok) {
    await notify("Nothing to act on", "Click into a field or select some text first.", false);
    return;
  }
  const choice = await promptForAction(tabId, state.frameId, state);
  if (!choice) {
    if (state.hasField) await clearFillTarget(tabId, state.frameId);
    return;
  }
  await enqueueWrite(() => runWrite(tabId, state, choice));
}

chrome.contextMenus.onClicked.addListener((info, tab) => {
  if (!tab?.id || info.menuItemId !== MENU_OPEN) return;
  openActionMenu(tab.id).catch((err) => {
    console.warn("[jarela] context menu action failed:", err);
  });
});

// Shortcut for sites that hijack right-click; rebindable at chrome://extensions/shortcuts.
chrome.commands?.onCommand.addListener((command, tab) => {
  if (!tab?.id || command !== "fill-focused-field") return;
  if (isAppUrl(tab.url)) {
    void notify(
      `${BRAND.name} fill menu`,
      `The fill/rewrite menu doesn't run on the ${BRAND.name} app itself. Use it on a page with an editable field.`,
      false,
    );
    return;
  }
  openActionMenu(tab.id).catch((err) => {
    console.warn("[jarela] keyboard command failed:", err);
  });
});

// Toolbar click → picker in the active tab, or the options page (with a
// reason) when the app isn't reachable.
chrome.action.onClicked.addListener(async (tab) => {
  if (!tab?.id) return;
  const healthyNow = await checkHealth();
  await applyHealthState(healthyNow);
  if (!healthyNow) {
    await notify(
      `Can't reach ${BRAND.name}`,
      `${buildBase(currentConfig)} didn't respond. Opening settings — confirm the host and port, or start the ${BRAND.name} server.`,
      false,
    );
    try {
      await chrome.runtime.openOptionsPage();
    } catch (err) {
      console.warn("[jarela] failed to open options page:", err);
    }
    return;
  }
  try {
    await startPickerInTab(tab.id);
  } catch (err) {
    if (err?.code === "jarela_self_tab") {
      await notify("Can't capture this page", `This is the ${BRAND.name} app itself. Open the page you want to capture and try again.`);
      return;
    }
    // Most common: the page disallows content scripts (chrome://, web store).
    await notify("Can't capture this page", "Chrome blocks content scripts on this URL. Try a regular http(s) page.");
    console.warn("[jarela] picker injection failed:", err);
  }
});

// ==== Message router. Content scripts POST through the SW so requests use the
// extension's host permissions instead of hitting CORS from the page origin.

const okResponse = (body) => ({ ok: true, status: 200, body });
const errorResponse = (error, status = 0) => ({ ok: false, status, body: { error } });
const commandResponse = (r) => ({ ok: r.ok, status: r.ok ? 200 : 0, body: r.ok ? r.data : { error: r.error } });

function parseTabId(payload) {
  const tabId = Number(payload?.tab_id);
  return Number.isInteger(tabId) && tabId > 0 ? tabId : null;
}

async function handleFormSubmission(msg, sender) {
  const senderUrl = typeof sender?.tab?.url === "string" ? sender.tab.url : "";
  const submittedUrl = typeof msg.payload?.url === "string" ? msg.payload.url : "";
  if (!senderUrl || !submittedUrl
    || new URL(senderUrl).origin !== new URL(submittedUrl).origin
    || new URL(submittedUrl).origin === buildBase(currentConfig)) {
    return errorResponse("Submission URL does not match the sending tab.", 400);
  }
  if (!(await isFormCaptureEnabled())) return errorResponse("Automatic form capture is disabled.", 409);
  const out = await postJson(formSubmissionUrl(currentConfig), await withSelectedAgent(msg.payload));
  if (!out.ok) await notify("Form preference capture failed", out.body?.error ?? `HTTP ${out.status}`, false);
  return out;
}

async function pinTab(tab, unusableError) {
  if (!tab?.id || !isUsableUrl(tab.url) || isAppUrl(tab.url)) {
    return errorResponse(isAppUrl(tab?.url) ? SELF_TAB_PIN_ERROR : unusableError);
  }
  return okResponse({ pin: await setPinnedTab(storage, tab) });
}

const MESSAGE_HANDLERS = {
  "jarela-set-form-submission-capture": (msg) => setFormSubmissionCapture(msg.enabled === true),
  "jarela-form-submission": handleFormSubmission,
  "jarela-start-picker": async () => {
    const tab = await activeTab();
    if (!tab?.id) return errorResponse("No active tab");
    if (isAppUrl(tab.url)) return errorResponse(`the ${BRAND.name} app itself is not a capture target`);
    await startPickerInTab(tab.id);
    return okResponse({ started: true });
  },
  // Content scripts can't call captureVisibleTab; the picker crops the PNG itself.
  "jarela-capture-visible-tab": async (msg, sender) => {
    const tab = await activeTab();
    if (!tab?.id || tab.id !== sender?.tab?.id) return errorResponse("tab mismatch");
    try {
      return okResponse({ dataUrl: await chrome.tabs.captureVisibleTab(tab.windowId, { format: "png" }) });
    } catch (err) {
      return errorResponse(String(err?.message ?? err));
    }
  },
  // Routed through the selected agent, or every pick lands on the default agent.
  "jarela-capture": async (msg) => {
    const out = await postJson(captureUrl(currentConfig), await withSelectedAgent(msg.payload));
    await applyAgentIconHintFromBody(out?.body);
    return out;
  },
  "jarela-list-agents": listAgentsCompat,
  "jarela-get-agent": async () => okResponse({ agent_id: await getSelectedAgentId(storage) }),
  "jarela-set-agent": async (msg) => {
    await setSelectedAgentId(msg.payload?.agent_id ?? null);
    return okResponse({ saved: true });
  },
  "jarela-get-pinned-tab": async () => okResponse({ pin: await readPin() }),
  "jarela-get-foreground-tab": async () => okResponse({ foreground: await readForeground() }),
  "jarela-sidepanel-adopt-current-tab": async () => {
    const result = await recordSidePanelCurrentTab({ ...foregroundTrackerDeps, getPinnedTab: readPin });
    scheduleForegroundPush();
    return okResponse(result);
  },
  "jarela-list-tabs": async () => commandResponse(await dispatchCommand(chromeDeps, { type: "tabs", include_unusable: true })),
  "jarela-activate-tab": async (msg) => {
    const tabId = parseTabId(msg.payload);
    if (tabId === null) return errorResponse("invalid tab id");
    return commandResponse(await dispatchCommand(chromeDeps, { type: "activate_tab", tab_id: tabId }));
  },
  // "This tab" from the popup: the resolver picks the last-focused page, not the popup.
  "jarela-pin-current-tab": async () => {
    const resolved = await resolveTargetTab(tabTargetDeps);
    if (!resolved?.tab?.id) return errorResponse(resolved?.reason ?? "no tab to pin");
    return pinTab(resolved.tab, SELF_TAB_PIN_ERROR);
  },
  "jarela-pin-tab": async (msg) => {
    const tabId = parseTabId(msg.payload);
    if (tabId === null) return errorResponse("invalid tab id");
    return pinTab(await getTab(tabId), "tab URL is not scriptable (chrome:// / blank / extension page)");
  },
  "jarela-unpin-tab": async () => {
    await clearPinnedTab(storage);
    return okResponse({ pin: null });
  },
  "jarela-get-status": async () => okResponse({ healthy: lastHealthy, pollLoopActive: browserPollLoopActive }),
};

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg?.type) return false;
  (async () => {
    if (!Object.hasOwn(MESSAGE_HANDLERS, msg.type)) return errorResponse(`Unknown message type: ${msg.type}`);
    return MESSAGE_HANDLERS[msg.type](msg, sender);
  })()
    .catch((err) => errorResponse(String(err)))
    .then(sendResponse);
  return true; // async response
});

// ==== Browser-control long-poll loop: /browser/poll (~25s) → dispatch →
// /browser/result. The revival alarm self-heals it.

let browserPollLoopActive = false;
let browserPollConsecutiveErrors = 0;

// → { command } | { idle: true } (long-poll timeout) | { error: true }
async function pollOnceForCommand() {
  const ctrl = new AbortController();
  // Slightly above the server's 25s wait so its idle resolve lands first.
  const t = setTimeout(() => ctrl.abort(), 28_000);
  try {
    const res = await fetch(browserPollUrl(currentConfig), {
      ...jsonInit("POST", { wait_ms: 25_000, protocol: BROWSER_PROTOCOL_VERSION, version: chrome.runtime.getManifest().version }),
      signal: ctrl.signal,
    });
    clearTimeout(t);
    if (!res.ok) return { error: true };
    const body = await res.json();
    return body?.command ? { command: body.command } : { idle: true };
  } catch {
    clearTimeout(t);
    return { error: true };
  }
}

async function postCommandResult(cmdId, outcome) {
  try {
    await fetch(browserResultUrl(currentConfig), jsonInit("POST", { cmd_id: cmdId, ...outcome }));
  } catch (err) {
    console.warn("[jarela] failed to POST browser-control result:", err);
  }
}

async function postCommandProgress(cmdId, phase) {
  if (!cmdId || !phase) return;
  try {
    await fetch(browserProgressUrl(currentConfig), jsonInit("POST", { cmd_id: cmdId, phase }));
  } catch {
    // Best-effort only; the final result is authoritative.
  }
}

function captureVisibleTabDep(windowId, opts) {
  return new Promise((resolve, reject) => {
    chrome.tabs.captureVisibleTab(windowId ?? null, { format: opts?.format ?? "png" }, (dataUrl) => {
      const err = chrome.runtime.lastError;
      if (err) reject(new Error(err.message ?? "captureVisibleTab failed"));
      else resolve(dataUrl);
    });
  });
}

// Resolves once the tab reports `complete`, or after the timeout regardless.
function waitTabLoaded(tabId, timeoutMs) {
  return new Promise((resolve) => {
    let settled = false;
    const settle = () => {
      if (settled) return;
      settled = true;
      try { chrome.tabs.onUpdated.removeListener(listener); } catch { /* */ }
      resolve();
    };
    const listener = (changedId, info) => {
      if (changedId === tabId && info.status === "complete") settle();
    };
    chrome.tabs.onUpdated.addListener(listener);
    setTimeout(settle, Math.max(1000, timeoutMs ?? 30_000));
  });
}

// Crop a base64 screenshot to the page-reported element bounds
// (OffscreenCanvas is available in MV3 workers since Chrome 119).
async function cropBase64Image(base64Full, bounds, format) {
  const bitmap = await createImageBitmap(await (await fetch(`data:image/${format};base64,${base64Full}`)).blob());
  const dpr = bounds.dpr ?? 1;
  const x = Math.max(0, Math.round(bounds.x * dpr));
  const y = Math.max(0, Math.round(bounds.y * dpr));
  const w = Math.min(bitmap.width - x, Math.round(bounds.width * dpr));
  const h = Math.min(bitmap.height - y, Math.round(bounds.height * dpr));
  if (w <= 0 || h <= 0) throw new Error("element bounds reduced to zero after clipping to viewport");
  const cropped = await cropBitmapToBase64(bitmap, x, y, w, h, `image/${format}`);
  if (cropped === null) throw new Error("2d canvas context unavailable");
  return cropped;
}

async function browserPollLoop() {
  if (browserPollLoopActive) return;
  browserPollLoopActive = true;
  try {
    while (true) {
      const r = await pollOnceForCommand();
      if (r?.error) {
        // Exponential backoff capped at 30s; the revival alarm covers the rest.
        browserPollConsecutiveErrors += 1;
        const wait = Math.min(1000 * Math.pow(2, browserPollConsecutiveErrors - 1), 30_000);
        await new Promise((res) => setTimeout(res, wait));
        continue;
      }
      browserPollConsecutiveErrors = 0;
      const cmd = r?.command;
      if (!cmd) continue;
      void postCommandProgress(cmd.cmd_id, "picked");
      let outcome;
      try {
        outcome = await gateAndDispatch(cmd);
      } catch (err) {
        outcome = { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
      await postCommandResult(cmd.cmd_id, outcome);
    }
  } finally {
    browserPollLoopActive = false;
  }
}

function resumeBrowserPollLoop() {
  if (!lastHealthy || browserPollLoopActive) return;
  void browserPollLoop();
}

// ==== Approval gate + overlay: a per-origin opt-in before driving a page the
// user can't see; the banner shows who is in control during each command.

const pendingApprovals = new Map(); // requestId -> { resolve, reject, timer, tabId }

async function ensureOverlayInjected(tabId) {
  try {
    await chrome.scripting.executeScript({ target: { tabId }, files: ["agent-overlay.js"] });
  } catch (err) {
    // Scripting-blocked pages: dispatchCommand fails with its own error.
    console.warn("[jarela] could not inject overlay:", err);
  }
}

async function sendOverlay(tabId, msg) {
  try {
    await chrome.tabs.sendMessage(tabId, { __jarela: true, ...msg });
  } catch {
    // The tab may have been closed / navigated. Ignore.
  }
}

function requestUserApproval(tabId, host, action, details = null) {
  const requestId = `appr_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      if (!pendingApprovals.delete(requestId)) return;
      void sendOverlay(tabId, { type: "agent-overlay:cancel-approval" });
      resolve(undefined); // soft-dismiss → gate rejects without persisting
    }, APPROVAL_TIMEOUT_MS);
    pendingApprovals.set(requestId, { resolve, reject, timer, tabId });
    void chrome.tabs
      .sendMessage(tabId, { __jarela: true, type: "agent-overlay:request-approval", requestId, host, action, details })
      .catch((err) => {
        clearTimeout(timer);
        pendingApprovals.delete(requestId);
        reject(err);
      });
  });
}

// For navigate the decision is about the destination, not the current page.
function deriveCommandHost(tab, command) {
  if (command?.type === "navigate" && typeof command.url === "string") {
    try { return new URL(command.url).hostname; } catch { /* fall through */ }
  }
  return hostOf(tab?.url);
}

async function gateAndDispatch(cmd) {
  if (cmd?.type === "tabs" || cmd?.type === "activate_tab") return dispatchCommand(chromeDeps, cmd);

  // Resolve like the dispatcher will, so the prompt lands on the right tab.
  const resolved = await resolveTargetTab(tabTargetDeps);
  const tab = resolved?.tab;
  if (!tab?.id) return { ok: false, error: resolved?.reason ?? "no active tab" };
  // Refuse before prompting: approving an action that can never run is noise.
  if (isAppUrl(tab.url)) return selfTabRefusal();
  const host = deriveCommandHost(tab, cmd);
  if (!host) return { ok: false, error: "cannot determine target origin for approval (chrome:// or empty tab)" };

  await ensureOverlayInjected(tab.id);
  // Watched only if it is the tracked foreground tab and still active; a
  // pinned background target fails this, which is the point (ADR-0083).
  const foreground = await readForeground();
  const targetFocused = !!foreground && foreground.tabId === tab.id && tab.active !== false;
  await postCommandProgress(cmd.cmd_id, targetFocused ? "approval_checking" : "approval_waiting_background");
  const gate = await gateCommand({
    storage,
    host,
    action: cmd.type,
    targetFocused,
    promptDetails: classifyCommandRisk(cmd, { host, url: tab.url }),
    prompt: ({ host: h, action, details }) => requestUserApproval(tab.id, h, action, details),
  });
  if (!gate.allow) return { ok: false, error: gate.reason };
  await postCommandProgress(cmd.cmd_id, "approved");

  await sendOverlay(tab.id, { type: "agent-overlay:show", action: cmd.type });
  try {
    return await dispatchCommand(chromeDeps, cmd);
  } finally {
    await sendOverlay(tab.id, { type: "agent-overlay:hide" });
  }
}

chrome.runtime.onMessage.addListener((msg) => {
  if (!msg || msg.__jarela !== true) return undefined;
  if (msg.type === "agent-overlay:approval-response") {
    const entry = pendingApprovals.get(msg.requestId);
    if (entry) {
      pendingApprovals.delete(msg.requestId);
      clearTimeout(entry.timer);
      entry.resolve(msg.choice);
    }
  } else if (msg.type === "agent-overlay:stop-requested") {
    // Kill switch: deny the active host so queued commands bounce without prompting.
    void (async () => {
      try {
        const tab = await activeTab();
        if (!tab?.url) return;
        const host = new URL(tab.url).hostname;
        if (host) await setApproval(storage, host, "denied");
      } catch (err) {
        console.warn("[jarela] stop-requested handler failed:", err);
      }
    })();
  }
  return undefined;
});
