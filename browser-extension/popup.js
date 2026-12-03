// Popup UI. Product strings come from lib/brand.mjs so a rebranded build
// only regenerates that module.

import { BRAND, applyBrand } from "./lib/brand.mjs";

applyBrand();

const $ = (id) => document.getElementById(id);
const errorOf = (res) => res?.body?.error ?? "unknown error";

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function currentAgentId() {
  const v = String($("agent")?.value ?? "").trim();
  return v.length > 0 ? v : null;
}

function initials(name) {
  const txt = String(name || "AI").trim();
  if (!txt) return "AI";
  const parts = txt.split(/\s+/).filter(Boolean);
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
  return (parts[0][0] + parts[1][0]).toUpperCase();
}

function setStatus(text, kind = "") {
  const status = $("status");
  status.textContent = text;
  status.className = `status ${kind}`.trim();
}

async function callBackground(type, payload) {
  return chrome.runtime.sendMessage({ type, payload });
}

function renderAgentAvatar(agent) {
  const img = $("agent-avatar-img");
  const fallback = $("agent-avatar-fallback");
  const rawIcon = typeof agent?.icon === "string" ? agent.icon.trim() : "";
  // bundle:* values are toolbar-icon hints, not image URLs; anything that is
  // not a URL / data URL renders the initials fallback instead of a blank <img>.
  const isLoadable =
    rawIcon.length > 0 &&
    !rawIcon.toLowerCase().startsWith("bundle:") &&
    ["data:", "http://", "https://", "/"].some((prefix) => rawIcon.startsWith(prefix));

  function showFallback() {
    img.style.display = "none";
    img.removeAttribute("src");
    fallback.textContent = initials(agent?.name ?? "AI");
    fallback.style.display = "inline";
  }

  if (!isLoadable) {
    showFallback();
    return;
  }
  img.onerror = () => { showFallback(); };
  img.onload = () => {
    img.style.display = "block";
    fallback.style.display = "none";
  };
  img.src = rawIcon;
}

function setOptions(sel, options) {
  sel.innerHTML = "";
  for (const [value, label] of options) {
    const opt = el("option", "", label);
    opt.value = value;
    sel.appendChild(opt);
  }
}

async function loadAgents() {
  const sel = $("agent");
  if (!sel) return;
  setOptions(sel, [["", "Loading agents..."]]);

  const [listRes, savedRes] = await Promise.all([
    callBackground("jarela-list-agents"),
    callBackground("jarela-get-agent"),
  ]);
  if (!listRes?.ok) {
    setOptions(sel, [["", "No agents available"]]);
    setStatus(`Could not load agents: ${errorOf(listRes)}`, "err");
    renderAgentAvatar(null);
    return;
  }

  const agents = Array.isArray(listRes?.body?.agents) ? listRes.body.agents : [];
  if (agents.length === 0) {
    setOptions(sel, [["", "No agents available"]]);
    renderAgentAvatar(null);
    return;
  }
  setOptions(sel, agents.map((a) => [a.id, a.is_default ? `${a.name} (default)` : a.name]));

  const savedAgentId = typeof savedRes?.body?.agent_id === "string" ? savedRes.body.agent_id : "";
  const defaultAgentId = typeof listRes?.body?.default_agent_id === "string" ? listRes.body.default_agent_id : "";
  const target = savedAgentId || defaultAgentId || agents[0].id;
  sel.value = agents.some((a) => a.id === target) ? target : agents[0].id;
  renderAgentAvatar(agents.find((a) => a.id === sel.value) ?? agents[0]);
  await callBackground("jarela-set-agent", { agent_id: sel.value });

  sel.addEventListener("change", async () => {
    renderAgentAvatar(agents.find((a) => a.id === currentAgentId()) ?? null);
    await callBackground("jarela-set-agent", { agent_id: currentAgentId() });
  });
}

$("pick").addEventListener("click", async () => {
  setStatus("Starting picker…");
  const res = await callBackground("jarela-start-picker");
  if (res?.ok) {
    setStatus("Picker started in active tab.", "ok");
    window.close();
  } else {
    setStatus(`Picker failed: ${errorOf(res)}`, "err");
  }
});

// Pre-fetched so the click handler can call chrome.sidePanel.open()
// synchronously: any await before it loses the user gesture.
let cachedWindowId = null;
let cachedTabId = null;

async function primeSidePanelContext() {
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (tab?.windowId !== undefined) cachedWindowId = tab.windowId;
    if (tab?.id !== undefined) cachedTabId = tab.id;
    if (cachedTabId !== null) {
      try {
        await chrome.sidePanel.setOptions({ tabId: cachedTabId, path: "panel.html", enabled: true });
      } catch {
        // non-fatal; open() will surface a real error if anything is wrong
      }
    }
  } catch {
    // ignore; click handler will report a clear error
  }
}

$("open-jarela").addEventListener("click", () => {
  const openFailed = (err) => setStatus(`Could not open ${BRAND.name}: ${err?.message ?? String(err)}`, "err");
  setStatus(`Opening ${BRAND.name}…`);
  if (cachedWindowId === null && cachedTabId === null) {
    setStatus(`Could not open ${BRAND.name}: no active window yet, try again.`, "err");
    return;
  }
  let openPromise;
  try {
    openPromise = chrome.sidePanel.open(cachedWindowId !== null ? { windowId: cachedWindowId } : { tabId: cachedTabId });
  } catch (err) {
    openFailed(err);
    return;
  }
  Promise.resolve(openPromise)
    .then(() => {
      setStatus(`Opened ${BRAND.name}.`, "ok");
      window.close();
    })
    .catch(openFailed);
});

void loadAgents();
void primeSidePanelContext();

// ==== Tab pinning + connection status

function shortenUrl(url) {
  if (typeof url !== "string" || url.length === 0) return "";
  const clip = (s) => (s.length > 42 ? `${s.slice(0, 39)}…` : s);
  try {
    const u = new URL(url);
    return clip(`${u.pathname}${u.search}`);
  } catch {
    return clip(url);
  }
}

function tabLabel(tab) {
  return tab?.title || tab?.host || shortenUrl(tab?.url) || `Tab ${tab?.tab_id ?? ""}`.trim();
}

function clearTabList(text) {
  const list = $("tab-list");
  if (!list) return;
  list.innerHTML = "";
  const body = el("div");
  body.appendChild(el("div", "tab-title", text));
  const row = el("div", "tab-row unusable");
  row.appendChild(body);
  list.appendChild(row);
}

function renderTabBadges(container, tab) {
  const badges = [];
  if (tab.foreground) badges.push(["current", "hot"]);
  else if (tab.active && tab.focused_window) badges.push(["active", "hot"]);
  if (tab.pinned_target) badges.push(["pinned", "pin"]);
  if (tab.self) badges.push(["self", ""]);
  else if (!tab.usable) badges.push(["blocked", ""]);
  for (const [label, cls] of badges) {
    container.appendChild(el("span", `tab-badge ${cls}`.trim(), label));
  }
}

// Row buttons re-render the target card after their action completes.
function tabButton(label, disabled, onClick) {
  const button = el("button", "", label);
  button.type = "button";
  button.disabled = disabled;
  button.addEventListener("click", async () => {
    await onClick();
    await renderTargetCard();
  });
  return button;
}

function renderTabRow(tab) {
  const current = tab.foreground || (tab.active && tab.focused_window);
  const row = el("div", `tab-row ${current ? "current" : ""} ${tab.usable ? "" : "unusable"}`.trim());

  const body = el("div", "tab-body");
  const title = el("div", "tab-title", tabLabel(tab));
  title.title = tab.title || "";
  const meta = el("div", "tab-meta", tab.host || shortenUrl(tab.url) || tab.unusable_reason || "metadata unavailable");
  meta.title = tab.url || tab.unusable_reason || "";
  const badges = el("div", "tab-badges");
  renderTabBadges(badges, tab);
  body.append(title, meta, badges);

  const buttons = el("div", "tab-buttons");
  buttons.append(
    tabButton("Focus", !tab.tab_id || Boolean(tab.self), async () => {
      setStatus(`Focusing ${tabLabel(tab)}…`);
      const out = await callBackground("jarela-activate-tab", { tab_id: tab.tab_id });
      if (out?.ok) setStatus("Focused tab.", "ok");
      else setStatus(`Could not focus tab: ${errorOf(out)}`, "err");
    }),
    tabButton(tab.pinned_target ? "Pinned" : "Pin", !tab.usable || tab.pinned_target, async () => {
      setStatus(`Pinning ${tabLabel(tab)}…`);
      const out = await callBackground("jarela-pin-tab", { tab_id: tab.tab_id });
      if (out?.ok) setStatus(`Pinned ${out.body?.pin?.host ?? "tab"}.`, "ok");
      else setStatus(`Could not pin tab: ${errorOf(out)}`, "err");
    }),
  );
  row.append(body, buttons);
  return row;
}

async function renderTabList() {
  const list = $("tab-list");
  if (!list) return;
  const res = await callBackground("jarela-list-tabs");
  if (!res?.ok) {
    clearTabList(`Could not list tabs: ${errorOf(res)}`);
    return;
  }
  const tabs = Array.isArray(res.body?.tabs) ? res.body.tabs : [];
  if (tabs.length === 0) {
    clearTabList("No browser tabs visible to the extension");
    return;
  }
  list.innerHTML = "";
  for (const tab of tabs) list.appendChild(renderTabRow(tab));
}

// Health drives the dot; the pin (or, without one, the tracked foreground
// tab the agent will drive) drives the host/sub text.
async function renderTargetCard() {
  const [pinRes, statusRes, fgRes] = await Promise.all([
    callBackground("jarela-get-pinned-tab"),
    callBackground("jarela-get-status"),
    callBackground("jarela-get-foreground-tab"),
  ]);
  const pin = pinRes?.body?.pin ?? null;
  const fg = fgRes?.body?.foreground ?? null;
  const healthy = statusRes?.body?.healthy === true;

  const dot = $("target-dot");
  dot.className = `target-dot ${healthy ? "ok" : "err"}`;
  dot.title = healthy ? `Connected to ${BRAND.name}` : `Not connected to ${BRAND.name}`;

  const pinBtn = $("pin-tab");
  let host = "No active tab";
  let sub = healthy ? "Open an http/https page to start" : `${BRAND.name} server not reachable`;
  let canPin = true;
  if (pin) {
    host = `🎯 ${pin.host || "(unknown host)"}`;
    sub = pin.title || shortenUrl(pin.url) || "Pinned tab";
    // Swap the pin in one click when another scriptable tab is in front.
    canPin = Boolean(fg && fg.tabId && fg.tabId !== pin.tabId);
  } else if (fg) {
    host = `👁️ ${fg.host || "(unknown host)"}`;
    sub = fg.title || shortenUrl(fg.url) || "Foreground tab";
  }
  $("target-host").textContent = host;
  $("target-sub").textContent = sub;
  pinBtn.hidden = !canPin;
  pinBtn.textContent = pin && canPin ? "Pin this tab instead" : "Pin this tab";
  $("unpin-tab").hidden = !pin;
  await renderTabList();
}

$("pin-tab").addEventListener("click", async () => {
  setStatus("Pinning current tab…");
  const prev = await callBackground("jarela-get-pinned-tab");
  const hadPin = !!prev?.body?.pin;
  const res = await callBackground("jarela-pin-current-tab");
  if (res?.ok) {
    const host = res.body?.pin?.host ?? "tab";
    setStatus(hadPin ? `Pinned ${host}. Previous pin released.` : `Pinned ${host}.`, "ok");
    await renderTargetCard();
  } else {
    setStatus(`Could not pin tab: ${errorOf(res)}`, "err");
  }
});

$("unpin-tab").addEventListener("click", async () => {
  const res = await callBackground("jarela-unpin-tab");
  if (res?.ok) {
    setStatus("Unpinned.", "ok");
    await renderTargetCard();
  } else {
    setStatus(`Could not unpin: ${errorOf(res)}`, "err");
  }
});

// Keep the card live when the SW changes the pin/foreground (e.g. auto-release on close).
chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== "local") return;
  if (Object.hasOwn(changes, "jarelaPinnedTab") || Object.hasOwn(changes, "jarelaForegroundTab")) {
    void renderTargetCard();
  }
});

void renderTargetCard();
