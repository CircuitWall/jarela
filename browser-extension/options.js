// Options page. Schema, URLs and the health probe live in lib/config.mjs so
// the service worker and this page validate the same way.

import {
  STORAGE_KEY,
  FORM_SUBMISSION_CAPTURE_KEY,
  FORM_SUBMISSION_CAPTURE_ORIGINS,
  parseConfig,
  loadStoredConfig,
  getSelectedAgentId,
  probeHealth,
  isValidHost,
  isValidPort,
  isValidScheme,
  buildBase,
  buildOriginPatterns,
  matchesLaunchUrl,
  appUrl,
} from "./lib/config.mjs";
import { BRAND, applyBrand, mountUpstreamCredit } from "./lib/brand.mjs";

applyBrand();
mountUpstreamCredit(document.getElementById("upstream-credit"));

const $ = (id) => document.getElementById(id);
const schemeEl = $("scheme");
const hostEl = $("host");
const portEl = $("port");
const preferPwaEl = $("preferPwa");
const autoOpenEl = $("autoOpen");
const formSubmissionCaptureEl = $("formSubmissionCapture");
const formCaptureError = $("formCaptureError");
const saveBtn = $("save");
const testBtn = $("test");
const openBtn = $("open");
const formError = $("formError");
const statusEl = document.querySelector(".status");
const statusLabel = statusEl.querySelector(".label");
const detailEl = $("detail");

function setStatus(state, label, detail = "") {
  statusEl.dataset.state = state;
  statusLabel.textContent = label;
  detailEl.textContent = detail;
}

function setFormError(msg) {
  formError.textContent = msg || "";
}

function writeForm(cfg) {
  schemeEl.value = cfg.scheme;
  hostEl.value = cfg.host;
  portEl.value = String(cfg.port);
  preferPwaEl.checked = cfg.preferPwa;
  autoOpenEl.checked = cfg.autoOpen;
}

function validate(raw) {
  if (!isValidScheme(raw.scheme)) return "Scheme must be http or https.";
  if (!isValidHost(raw.host)) return "Host must be a hostname or IPv4 address (no slashes, ports, or paths).";
  if (!isValidPort(raw.port)) return "Port must be an integer between 1 and 65535.";
  return null;
}

// The validated form as a config, or null after showing the validation error.
function readValidForm() {
  setFormError("");
  const raw = {
    scheme: schemeEl.value,
    host: hostEl.value.trim(),
    port: Number(portEl.value),
    preferPwa: preferPwaEl.checked,
    autoOpen: autoOpenEl.checked,
  };
  const err = validate(raw);
  if (err) {
    setFormError(err);
    return null;
  }
  return parseConfig(raw);
}

async function ensureHostPermission(cfg) {
  try {
    return await chrome.permissions.request({ origins: buildOriginPatterns(cfg) });
  } catch {
    return false;
  }
}

async function setFormSubmissionCapture(enabled) {
  formCaptureError.textContent = "";
  formSubmissionCaptureEl.disabled = true;
  try {
    if (enabled) {
      const granted = await chrome.permissions.request({ origins: FORM_SUBMISSION_CAPTURE_ORIGINS });
      if (!granted) throw new Error("All-sites access was not granted.");
    }
    const result = await chrome.runtime.sendMessage({ type: "jarela-set-form-submission-capture", enabled });
    if (!result?.ok) {
      throw new Error(result?.body?.error || "Could not update form-capture settings.");
    }
  } catch (err) {
    formSubmissionCaptureEl.checked = !enabled;
    formCaptureError.textContent = err?.message || String(err);
  } finally {
    formSubmissionCaptureEl.disabled = false;
  }
}

async function runTest(cfg) {
  const base = buildBase(cfg);
  setStatus("checking", "Checking…", `Probing ${base}`);
  const result = await probeHealth(cfg);
  if (result.ok) {
    setStatus("ok", "Connected", `${BRAND.name} responded at ${base}.`);
  } else if (result.status) {
    setStatus("err", "Unhealthy", `${base} responded with HTTP ${result.status}.`);
  } else {
    setStatus("err", "Not reachable", `Could not reach ${base}. Is the ${BRAND.name} server running there?`);
  }
  return result.ok;
}

// Prefer the installed PWA window, falling back to a tab. `management` is
// broad, so it is only requested once the user opts in to PWA mode.
async function openJarela(cfg) {
  const agentId = await getSelectedAgentId(chrome.storage.local);
  if (cfg.preferPwa) {
    try {
      let granted = await chrome.permissions.contains({ permissions: ["management"] });
      if (!granted) {
        granted = await chrome.permissions.request({ permissions: ["management"] });
      }
      if (granted && chrome.management?.getAll) {
        const apps = await chrome.management.getAll();
        const match = apps.find((a) =>
          a.enabled &&
          (a.type === "hosted_app" || a.type === "packaged_app") &&
          matchesLaunchUrl(cfg, a.appLaunchUrl || a.homepageUrl || ""),
        );
        if (match) {
          await chrome.management.launchApp(match.id);
          return { launched: true, mode: "pwa" };
        }
      }
    } catch (err) {
      console.warn("[jarela] PWA launch failed, falling back to tab:", err);
    }
  }
  try {
    await chrome.tabs.create({ url: appUrl(cfg, { agentId }), active: true });
    return { launched: true, mode: "tab" };
  } catch (err) {
    console.warn("[jarela] tab open failed:", err);
    return { launched: false, mode: null };
  }
}

async function withButtonsDisabled(buttons, fn) {
  for (const b of buttons) b.disabled = true;
  try {
    return await fn();
  } finally {
    for (const b of buttons) b.disabled = false;
  }
}

async function save() {
  const cfg = readValidForm();
  if (!cfg) return;
  await withButtonsDisabled([saveBtn, testBtn, openBtn], async () => {
    if (!(await ensureHostPermission(cfg))) {
      setFormError(`Permission denied for that origin. The extension needs host access to reach ${BRAND.name}.`);
      return;
    }
    await chrome.storage.local.set({ [STORAGE_KEY]: cfg });
    if ((await runTest(cfg)) && cfg.autoOpen) await openJarela(cfg);
  });
}

async function init() {
  const cfg = await loadStoredConfig(chrome.storage.local);
  const captureSetting = await chrome.storage.local.get(FORM_SUBMISSION_CAPTURE_KEY);
  writeForm(cfg);
  formSubmissionCaptureEl.checked = captureSetting?.[FORM_SUBMISSION_CAPTURE_KEY] === true;
  await runTest(cfg);

  saveBtn.addEventListener("click", save);
  formSubmissionCaptureEl.addEventListener("change", () => {
    void setFormSubmissionCapture(formSubmissionCaptureEl.checked);
  });
  testBtn.addEventListener("click", () => {
    const valid = readValidForm();
    if (valid) void runTest(valid);
  });
  openBtn.addEventListener("click", async () => {
    const valid = readValidForm();
    if (valid) await withButtonsDisabled([openBtn], () => openJarela(valid));
  });

  for (const el of [schemeEl, hostEl, portEl]) {
    el.addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        void save();
      }
    });
  }
}

void init();
