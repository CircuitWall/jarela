// Browser-control executor for commands the SW long-polls from the server
// (lib/api/browser-control.ts). chrome.* is injected as deps.
//
// IMPORTANT: every `page*Fn` is serialized and re-evaluated inside the page,
// so it cannot see ANY module-scope binding — a reference throws there and
// reads as a silent no-op. Duplicate values locally (injection.test.mjs
// enforces this). Their node registry lives on the page's globalThis (ADR-0123 D1).
import { hostOf, isAppTab, isUsableUrl } from "./tab-target.mjs";

const DEFAULT_TIMEOUT_MS = 30_000;

// Click / fill / fill_many / press / scroll-into-view in one page payload.
// Resolution order is ref → selector; anything the page cannot resolve is
// reported as data (`reason`) so the dispatcher can refresh once and retry.
export function pageActFn(action, payload) {
  const REGISTRY_KEY = "__jarelaAgentNodes";
  const p = payload && typeof payload === "object" ? payload : {};
  const registry = globalThis[REGISTRY_KEY];
  const report = (fields) => ({ matched: false, action, ...fields });

  function lookupRef(ref) {
    if (typeof ref !== "number" || !registry || typeof registry.get !== "function") return null;
    const entry = registry.get(ref);
    if (!entry) return { stale: true };
    const node = entry.node ?? entry;
    if (node.isConnected !== true) {
      try { registry.delete(ref); } catch { /* best-effort */ }
      // Report what the ref used to be so the dispatcher can re-resolve by name.
      return {
        stale: true,
        previous: entry.role || entry.name ? { role: entry.role, name: entry.name } : null,
      };
    }
    return { el: node };
  }

  function resolve() {
    if (typeof p.ref === "number") {
      const hit = lookupRef(p.ref);
      if (hit?.el) return { el: hit.el, via: "ref" };
      if (hit?.stale && !p.selector) return { stale: true, previous: hit.previous };
    }
    if (typeof p.selector === "string" && p.selector) {
      const el = document.querySelector(p.selector);
      return el ? { el, via: "selector" } : { miss: true };
    }
    return { needsSnapshot: true };
  }

  function pointerSequence(el) {
    const Ctor = typeof PointerEvent === "function" ? PointerEvent : typeof MouseEvent === "function" ? MouseEvent : null;
    if (!Ctor) return;
    const rect = typeof el.getBoundingClientRect === "function" ? el.getBoundingClientRect() : null;
    const base = rect
      ? { clientX: Math.round(rect.left + rect.width / 2), clientY: Math.round(rect.top + rect.height / 2) }
      : {};
    for (const type of ["pointerover", "pointerdown", "mousedown", "pointerup", "mouseup"]) {
      try {
        el.dispatchEvent(new Ctor(type, { bubbles: true, cancelable: true, ...base }));
      } catch { /* constructor differences are not fatal */ }
    }
  }

  // A hint for the caller, not a refusal: frameworks often accept the click anyway.
  function isCovered(el) {
    try {
      const rect = el.getBoundingClientRect();
      if (!rect || (rect.width === 0 && rect.height === 0)) return false;
      const top = document.elementFromPoint(
        Math.min(Math.max(rect.left + rect.width / 2, 0), window.innerWidth - 1),
        Math.min(Math.max(rect.top + rect.height / 2, 0), window.innerHeight - 1),
      );
      if (!top || top === el) return false;
      return !el.contains(top) && !top.contains(el);
    } catch {
      return false;
    }
  }

  function setValue(el, value) {
    const text = String(value ?? "");
    if (el.tagName.toLowerCase() === "select") {
      const options = Array.from(el.options || []);
      const label = (o) => (o.textContent || "").trim().toLowerCase();
      const option =
        options.find((o) => o.value === text) ||
        options.find((o) => label(o) === text.trim().toLowerCase()) ||
        options.find((o) => (o.textContent || "").toLowerCase().includes(text.toLowerCase()));
      if (!option) {
        return { matched: false, reason: "option_not_found", options: options.slice(0, 12).map((o) => ({ value: o.value, label: (o.textContent || "").trim() })) };
      }
      el.value = option.value;
    } else if (el.isContentEditable) {
      el.textContent = text;
    } else if ("value" in el) {
      const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), "value")?.set;
      if (setter) setter.call(el, text);
      else el.value = text;
    } else {
      return { matched: false, reason: "not_fillable" };
    }
    el.dispatchEvent(new Event("input", { bubbles: true }));
    el.dispatchEvent(new Event("change", { bubbles: true }));
    return { matched: true };
  }

  function submitForm(el) {
    const form = el.form ?? el.closest?.("form") ?? null;
    if (form && typeof form.requestSubmit === "function") form.requestSubmit();
    else if (form && typeof form.submit === "function") form.submit();
    else dispatchKey(el, "Enter");
  }

  function dispatchKey(el, key) {
    const parts = String(key || "").split("+");
    const primary = parts[parts.length - 1] || "Enter";
    const init = {
      key: primary,
      code: primary.length === 1 ? `Key${primary.toUpperCase()}` : primary,
      bubbles: true,
      cancelable: true,
      altKey: parts.includes("Alt"),
      ctrlKey: parts.includes("Control") || parts.includes("Ctrl"),
      metaKey: parts.includes("Meta"),
      shiftKey: parts.includes("Shift"),
    };
    const target = el || document.activeElement || document.body;
    target.dispatchEvent(new KeyboardEvent("keydown", init));
    if (primary.length === 1) target.dispatchEvent(new KeyboardEvent("keypress", init));
    target.dispatchEvent(new KeyboardEvent("keyup", init));
    return { matched: true };
  }

  function scrollIntoView(el) {
    if (typeof el.scrollIntoView === "function") el.scrollIntoView({ block: "center", behavior: "instant" });
  }

  if (action === "fill_many") {
    const fields = Array.isArray(p.fields) ? p.fields : [];
    const results = fields.map((field) => ({
      ...pageActFn("fill", field),
      value_selector: field?.selector ?? null,
      value_ref: field?.ref ?? null,
    }));
    const submit = typeof p.submit_ref === "number" || typeof p.submit_selector === "string"
      ? pageActFn("click", { ref: p.submit_ref, selector: p.submit_selector })
      : null;
    const matched = results.filter((r) => r.matched).length;
    return {
      matched: matched === results.length && results.length > 0,
      matched_count: matched,
      total: results.length,
      fields: results,
      ...(submit ? { submit } : {}),
      ...(matched === results.length ? {} : { reason: "field_miss" }),
    };
  }

  if (action === "press" && typeof p.ref !== "number" && !p.selector) {
    // No locator: the key goes to whatever is focused (dismissing a modal or menu).
    const focused = document.activeElement || document.body;
    if (!focused) return report({ reason: "no_focus_target" });
    return { ...dispatchKey(focused, p.key), action, via: "focus" };
  }

  const target = resolve();
  if (target.stale) return report({ reason: "stale_ref", ...(target.previous ? { stale: target.previous } : {}) });
  if (target.needsSnapshot) return report({ reason: "needs_snapshot" });
  if (!target.el) return report({ reason: "no_match" });
  const { el, via } = target;

  if (action === "click") {
    scrollIntoView(el);
    const covered = isCovered(el);
    pointerSequence(el);
    el.click();
    return { matched: true, action, tag: el.tagName, via, covered };
  }
  if (action === "fill") {
    el.focus?.();
    const set = setValue(el, p.value);
    if (!set.matched) return report({ reason: set.reason, via, tag: el.tagName, ...(set.options ? { options: set.options } : {}) });
    if (p.submit) submitForm(el);
    return { matched: true, action, tag: el.tagName, via };
  }
  if (action === "press") {
    el.focus?.();
    return { ...dispatchKey(el, p.key), action, tag: el.tagName, via };
  }
  if (action === "scroll") {
    scrollIntoView(el);
    return { matched: true, action, tag: el.tagName, via, scrolled: "into-view" };
  }
  return report({ reason: `unknown_action:${action}` });
}

export function pageScrollFn(selector, to) {
  if (to === "top" || to === "bottom") {
    window.scrollTo({ top: to === "top" ? 0 : document.body.scrollHeight, behavior: "instant" });
    return { scrolled: to };
  }
  if (!selector) return { matched: false, reason: "selector required for to=into-view" };
  const el = document.querySelector(selector);
  if (!el) return { matched: false };
  el.scrollIntoView({ block: "center", behavior: "instant" });
  return { matched: true, scrolled: "into-view" };
}

export function pageExtractFn(selector, format, maxChars, offset) {
  const el = selector ? document.querySelector(selector) : document.body;
  if (!el) return { matched: false };
  let raw = "";
  if (format === "html") raw = el.innerHTML ?? "";
  else if (format === "outerHTML") raw = el.outerHTML ?? "";
  else raw = (el.innerText ?? el.textContent ?? "").trim();
  const cap = typeof maxChars === "number" && maxChars > 0 ? maxChars : 100_000;
  const start = typeof offset === "number" && offset > 0 ? Math.min(offset, raw.length) : 0;
  const end = Math.min(raw.length, start + cap);
  const truncated = end < raw.length;
  return {
    matched: true,
    format,
    content: raw.slice(start, end),
    truncated,
    original_length: raw.length,
    offset: start,
    next_offset: truncated ? end : null,
  };
}

export function pageWaitForSelectorFn(selector, timeoutMs) {
  return new Promise((resolve) => {
    if (document.querySelector(selector)) {
      resolve({ found: true });
      return;
    }
    const start = Date.now();
    const observer = new MutationObserver(() => {
      if (document.querySelector(selector)) {
        observer.disconnect();
        resolve({ found: true });
      }
    });
    observer.observe(document.documentElement, { childList: true, subtree: true });
    setTimeout(() => {
      observer.disconnect();
      resolve({ found: false, waited_ms: Date.now() - start });
    }, timeoutMs);
  });
}

// Resolve once the DOM has been quiet for `quietMs`, or at `maxMs`, so an
// auto-snapshot captures the committed page rather than a mid-render state.
export function pageWaitForDomIdleFn(quietMs, maxMs) {
  return new Promise((resolve) => {
    const start = Date.now();
    let observer = null;
    let quietTimer = null;
    let settled = false;
    function finish(idle) {
      if (settled) return;
      settled = true;
      try { if (observer) observer.disconnect(); } catch { /* noop */ }
      if (quietTimer) clearTimeout(quietTimer);
      resolve({ idle, waited_ms: Date.now() - start });
    }
    function armQuiet() {
      if (quietTimer) clearTimeout(quietTimer);
      quietTimer = setTimeout(() => finish(true), quietMs);
    }
    observer = new MutationObserver(() => {
      if (Date.now() - start >= maxMs) finish(false);
      else armQuiet();
    });
    observer.observe(document.documentElement, {
      childList: true,
      subtree: true,
      attributes: true,
      characterData: true,
    });
    setTimeout(() => finish(false), maxMs);
    armQuiet();
  });
}

// Poll for a page condition (`wait` commands and batch expectations). `idle`
// means the DOM stopped changing for quiet_ms and the document is complete —
// no network signal is visible from here.
export function pageWaitFn(opts) {
  const o = opts && typeof opts === "object" ? opts : {};
  const kind = o.for || "selector";
  const budgetMs = Math.max(50, Math.min(Number(o.timeout_ms) || 10_000, 60_000));
  const quietMs = Math.max(50, Math.min(Number(o.quiet_ms) || 500, 10_000));
  const start = Date.now();
  const includes = (haystack, needle) => haystack.toLowerCase().includes(String(needle).toLowerCase());

  function conditionMet() {
    if (kind === "selector") return Boolean(o.selector) && Boolean(document.querySelector(o.selector));
    if (kind === "text") {
      const body = document.body;
      return Boolean(o.text) && includes(String((body && (body.innerText || body.textContent)) || ""), o.text);
    }
    if (kind === "url") return Boolean(o.url) && includes(location.href, o.url);
    if (kind === "idle") return document.readyState === "complete" && Date.now() - start >= quietMs;
    if (kind === "time") return Date.now() - start >= budgetMs;
    return false;
  }

  return new Promise((resolve) => {
    if (conditionMet()) {
      resolve({ matched: true, for: kind, waited_ms: Date.now() - start });
      return;
    }
    const timer = setInterval(() => {
      const elapsed = Date.now() - start;
      if (conditionMet() || elapsed >= budgetMs) {
        clearInterval(timer);
        resolve({
          matched: conditionMet(),
          for: kind,
          waited_ms: elapsed,
          ...(conditionMet() ? {} : { reason: "timeout" }),
        });
      }
    }, 100);
  });
}

// Element bounds for screenshot cropping: captureVisibleTab only sees the
// viewport, so scroll the target into view and report device-pixel-aware
// bounds for the service worker to crop.
export function pageBoundsForTargetFn(locator) {
  const REGISTRY_KEY = "__jarelaAgentNodes";
  const p = typeof locator === "string" ? { selector: locator } : locator && typeof locator === "object" ? locator : {};
  const registry = globalThis[REGISTRY_KEY];
  let el = null;
  if (typeof p.ref === "number" && registry && typeof registry.get === "function") {
    const entry = registry.get(p.ref);
    const node = entry?.node ?? entry;
    if (node && node.isConnected === true) el = node;
  }
  if (!el && p.selector) el = document.querySelector(p.selector);
  if (!el) return { matched: false };
  el.scrollIntoView({ block: "center", behavior: "instant" });
  const rect = el.getBoundingClientRect();
  return {
    matched: true,
    dpr: window.devicePixelRatio || 1,
    x: rect.left,
    y: rect.top,
    width: rect.width,
    height: rect.height,
    viewport_width: window.innerWidth,
    viewport_height: window.innerHeight,
  };
}

// Selector-only alias kept for callers that pass a bare CSS string.
export const pageElementBoundsFn = pageBoundsForTargetFn;

// Compact structured view of the page (headings, landmarks, interactive
// controls with durable refs, an accessibility-style tree, and a text
// excerpt) so most steps need no screenshot round-trip.
export function pageSnapshotFn(opts) {
  const REGISTRY_KEY = "__jarelaAgentNodes";
  const COUNTER_KEY = "__jarelaAgentNextRef";
  const REF_BY_NODE_KEY = "__jarelaAgentRefByNode";
  const MAX_ENTRIES = 4000;
  const ACTIONABLE =
    "a[href], button, select, textarea, input:not([type=hidden]), [role=button], [role=link], [role=checkbox], [role=radio], [role=menuitem], [role=tab], [role=switch], [role=combobox], [role=listbox], [contenteditable=true]";

  const maxItems = (opts && opts.max_items) || 80;
  const includeHidden = !!(opts && opts.include_hidden);
  const filter = (opts && opts.filter) || "interactive";
  const maxDepth = (opts && opts.depth) || 15;
  const maxChars = (opts && opts.max_chars) || 20_000;

  const g = globalThis;
  if (!(g[REGISTRY_KEY] instanceof Map)) g[REGISTRY_KEY] = new Map();
  if (!(g[REF_BY_NODE_KEY] instanceof WeakMap)) g[REF_BY_NODE_KEY] = new WeakMap();
  const registry = g[REGISTRY_KEY];
  const refByNode = g[REF_BY_NODE_KEY];

  // A ref is durable for the life of a node: re-registering a connected node
  // returns the ref it already has.
  function refFor(el, meta) {
    const known = refByNode.get(el);
    if (typeof known === "number" && registry.has(known)) {
      if (meta) registry.set(known, meta);
      return known;
    }
    const next = Number(globalThis[COUNTER_KEY] || 1);
    globalThis[COUNTER_KEY] = next + 1;
    if (registry.size >= MAX_ENTRIES) registry.clear();
    registry.set(next, meta ?? { node: el });
    refByNode.set(el, next);
    return next;
  }

  function isVisible(el) {
    if (!el || el.nodeType !== 1) return false;
    if (el.hidden) return false;
    if (el.getAttribute("aria-hidden") === "true") return false;
    const rect = el.getBoundingClientRect();
    if (rect.width === 0 && rect.height === 0) return false;
    const cs = window.getComputedStyle(el);
    return !(cs.visibility === "hidden" || cs.display === "none" || cs.opacity === "0");
  }

  function trim(s, n) {
    if (!s) return "";
    const t = String(s).replace(/\s+/g, " ").trim();
    return t.length > n ? t.slice(0, n - 1) + "…" : t;
  }

  // ARIA name-calc lite: aria-label, labelledby, <label>, then text-ish attributes.
  function accessibleName(el) {
    const al = el.getAttribute("aria-label");
    if (al) return trim(al, 120);
    const lb = el.getAttribute("aria-labelledby");
    if (lb) {
      const parts = lb.split(/\s+/).map((id) => document.getElementById(id)?.textContent ?? "").join(" ");
      if (parts.trim()) return trim(parts, 120);
    }
    if (el.id) {
      const lbl = document.querySelector(`label[for="${CSS.escape(el.id)}"]`);
      if (lbl?.textContent) return trim(lbl.textContent, 120);
    }
    const parentLabel = el.closest && el.closest("label");
    if (parentLabel?.textContent) return trim(parentLabel.textContent, 120);
    if (el.placeholder) return trim(el.placeholder, 120);
    if (el.alt) return trim(el.alt, 120);
    if (el.title) return trim(el.title, 120);
    if (el.value && (el.tagName === "BUTTON" || el.tagName === "INPUT")) return trim(el.value, 120);
    return trim(el.innerText ?? el.textContent ?? "", 120);
  }

  // Collapse ARIA roles into a small vocabulary the model can reason about.
  function classify(el) {
    if (!el || typeof el.tagName !== "string") return null;
    const tag = el.tagName.toLowerCase();
    const role = el.getAttribute("role");
    if (tag === "a" && el.href) return "link";
    if (tag === "button" || role === "button") return "button";
    if (tag === "select" || role === "combobox" || role === "listbox") return "select";
    if (tag === "textarea") return "textarea";
    if (tag === "input") {
      const t = (el.type || "text").toLowerCase();
      if (t === "checkbox" || t === "radio") return t;
      if (t === "submit" || t === "button") return "button";
      if (t === "hidden") return null;
      return "textbox";
    }
    return ["link", "checkbox", "radio", "menuitem", "tab", "switch"].includes(role) ? role : null;
  }

  function cssEscape(s) {
    if (typeof CSS !== "undefined" && typeof CSS.escape === "function") return CSS.escape(s);
    return String(s).replace(/["\\]/g, "\\$&");
  }

  // Short stable selector: #id, [data-testid], [name], aria-label, nth-of-type.
  function buildSelector(el) {
    const tag = el.tagName.toLowerCase();
    if (el.id && /^[A-Za-z][\w-]*$/.test(el.id)) return `#${el.id}`;
    if (el.id) return `[id="${cssEscape(el.id)}"]`;
    const testid = el.getAttribute("data-testid");
    if (testid) return `[data-testid="${cssEscape(testid)}"]`;
    const name = el.getAttribute("name");
    if (name) return `${tag}[name="${cssEscape(name)}"]`;
    const al = el.getAttribute("aria-label");
    if (al && al.length <= 60) return `${tag}[aria-label="${cssEscape(al)}"]`;
    const parent = el.parentElement;
    if (!parent) return tag;
    let i = 1;
    for (let sib = el.previousElementSibling; sib; sib = sib.previousElementSibling) {
      if (sib.tagName === el.tagName) i += 1;
    }
    const parentSel = parent.id && /^[A-Za-z][\w-]*$/.test(parent.id) ? `#${parent.id} > ` : "";
    return `${parentSel}${tag}:nth-of-type(${i})`;
  }

  function inViewport(el) {
    const r = el.getBoundingClientRect();
    return r.bottom > 0 && r.top < window.innerHeight && r.right > 0 && r.left < window.innerWidth;
  }

  const headings = [];
  document.querySelectorAll("h1, h2, h3").forEach((h) => {
    if (headings.length >= 20) return;
    if (!includeHidden && !isVisible(h)) return;
    const t = trim(h.textContent, 100);
    if (t) headings.push({ level: Number(h.tagName.slice(1)), text: t });
  });

  const landmarks = [];
  document.querySelectorAll("main, nav, header, footer, aside, form, [role=main], [role=navigation], [role=banner], [role=contentinfo], [role=search], [role=form]").forEach((el) => {
    if (landmarks.length >= 12) return;
    if (!includeHidden && !isVisible(el)) return;
    landmarks.push({
      role: el.getAttribute("role") || el.tagName.toLowerCase(),
      name: trim(el.getAttribute("aria-label") || el.getAttribute("aria-labelledby") || "", 80),
    });
  });

  const interactive = [];
  const seen = new Set();
  const nodes = document.querySelectorAll(ACTIONABLE);
  for (const el of nodes) {
    if (interactive.length >= maxItems) break;
    if (seen.has(el)) continue;
    seen.add(el);
    if (!includeHidden && !isVisible(el)) continue;
    const role = classify(el);
    if (!role) continue;
    const name = accessibleName(el);
    const cssSelector = buildSelector(el);
    const item = {
      idx: interactive.length,
      ref: refFor(el, { node: el, role, name, selector: cssSelector }),
      role,
      name,
      selector: cssSelector,
      in_viewport: inViewport(el),
    };
    if (el.disabled === true || el.getAttribute("aria-disabled") === "true") item.disabled = true;
    if (role === "link" && el.href) item.href = el.href;
    if (role === "textbox" || role === "textarea") {
      item.value = trim(el.value, 80);
      if (el.placeholder) item.placeholder = trim(el.placeholder, 80);
      if (el.required) item.required = true;
      if (el.type) item.input_type = el.type;
    }
    if (role === "checkbox" || role === "radio" || role === "switch") {
      item.checked = el.checked === true || el.getAttribute("aria-checked") === "true";
    }
    if (role === "select") {
      const options = Array.from(el.options || []).slice(0, 12).map((o) => ({ value: o.value, label: trim(o.textContent, 60) }));
      if (options.length) item.options = options;
      item.value = el.value ?? "";
    }
    interactive.push(item);
  }

  // Accessibility-style tree: structure, labels and refs in one call. Text
  // nodes are included only when the caller asks for them.
  const TEXT_TAGS = new Set(["P", "LI", "TD", "TH", "DD", "DT", "BLOCKQUOTE", "PRE", "FIGCAPTION", "SUMMARY", "LABEL"]);
  const CONTAINER_TAGS = new Set(["MAIN", "NAV", "HEADER", "FOOTER", "ASIDE", "FORM", "SECTION", "ARTICLE"]);
  const TREE_MAX_NODES = 200;
  const scopeNode = typeof opts?.ref === "number" ? registry.get(opts.ref) : null;
  const scopeEl = scopeNode?.node ?? scopeNode;
  const scope = scopeEl && scopeEl.nodeType === 1 ? scopeEl : (document.body || document.documentElement || null);
  if (!scope) {
    return {
      url: location.href,
      title: document.title,
      fingerprint: null,
      tree: [],
      text: "",
      interactive: [],
      filter,
      error: "no document body to inspect",
    };
  }

  function describeNode(el) {
    const role = classify(el);
    if (role) return { role, name: accessibleName(el), actionable: true };
    const tag = el.tagName;
    if (/^H[1-6]$/.test(tag)) {
      const heading = trim(el.innerText ?? el.textContent, 140);
      return heading ? { role: `h${tag.slice(1)}`, name: heading, actionable: false } : null;
    }
    if (filter === "all" && CONTAINER_TAGS.has(tag)) {
      return { role: tag.toLowerCase(), name: trim(el.getAttribute("aria-label") || "", 80), actionable: false };
    }
    if (filter !== "interactive" && TEXT_TAGS.has(tag)) {
      const text = trim(el.innerText ?? el.textContent, 160);
      return text ? { role: tag.toLowerCase(), name: text, actionable: false } : null;
    }
    return null;
  }

  const tree = [];
  function walk(el, depth) {
    if (tree.length >= TREE_MAX_NODES || depth > maxDepth) return;
    if (!el || el.nodeType !== 1) return;
    if (!includeHidden && !isVisible(el)) return;
    const described = describeNode(el);
    if (described && (filter !== "interactive" || described.actionable)) {
      tree.push({
        depth,
        role: described.role,
        name: described.name,
        ...(described.actionable ? { ref: refFor(el, { node: el, role: described.role, name: described.name }) } : {}),
      });
    }
    for (const child of el.children) walk(child, depth + 1);
  }
  walk(scope, 0);

  const textBudget = filter === "interactive" ? Math.min(maxChars, 2_000) : maxChars;
  const rawText = String(scope.innerText ?? scope.textContent ?? "");
  const compactText = rawText.replace(/[ \t]+/g, " ").replace(/\n{3,}/g, "\n\n").trim();
  const text = compactText.length > textBudget ? `${compactText.slice(0, textBudget - 1)}…` : compactText;

  // FNV-1a over the page summary; local so the page can run it.
  function hashSnapshot(value) {
    const raw = JSON.stringify(value);
    let h = 2166136261;
    for (let i = 0; i < raw.length; i += 1) {
      h ^= raw.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    return (h >>> 0).toString(16).padStart(8, "0");
  }

  const fingerprint = hashSnapshot({
    url: location.href,
    title: document.title,
    headings,
    landmarks,
    interactive: interactive.map((item) => ({ role: item.role, name: item.name, selector: item.selector, disabled: item.disabled === true })),
    total_interactive: nodes.length,
  });

  return {
    url: location.href,
    title: document.title,
    fingerprint,
    viewport: { width: window.innerWidth, height: window.innerHeight, scroll_y: window.scrollY, doc_height: document.documentElement.scrollHeight },
    headings,
    landmarks,
    interactive,
    tree,
    tree_truncated: tree.length >= TREE_MAX_NODES,
    text,
    text_length: compactText.length,
    text_truncated: compactText.length > textBudget,
    filter,
    scope_ref: typeof opts?.ref === "number" ? opts.ref : null,
    truncated: nodes.length > interactive.length,
    total_interactive: nodes.length,
  };
}

// ==== Dispatcher

const NOT_EXECUTED = "Not executed: an earlier action in this step list failed.";
const SNAPSHOT_DEFAULTS = { max_items: 80, include_hidden: false, filter: "interactive" };
const ACT_PHASES = { click: "clicking", press: "pressing", fill: "filling", fill_many: "filling_many" };
const errorMessage = (err) => (err instanceof Error ? err.message : String(err));
const withSnapshot = (data, snapshot) => ({ ...data, ...(snapshot ? { snapshot } : {}) });

async function execInTab(deps, tabId, func, args = [], world) {
  const out = await deps.executeScript({ target: { tabId }, func, args, ...(world ? { world } : {}) });
  return out?.[0]?.result;
}

export function selfTabRefusal() {
  return {
    ok: false,
    error:
      "this tab is the Jarela app itself — it is not a browser-control target. " +
      "Target another tab instead.",
    data: { needs_tab: "self" },
  };
}

async function resolveTab(deps) {
  if (typeof deps.resolveTargetTab === "function") {
    const r = await deps.resolveTargetTab();
    if (r?.tab?.id) return { tab: r.tab };
    if (r?.reason) return { reason: r.reason };
  } else {
    const tab = (await deps.queryActiveTab({ active: true, currentWindow: true }))?.[0];
    if (tab?.id) return { tab };
  }
  return { reason: "no active tab — open an http/https page and retry" };
}

async function listTabs(deps, includeUnusable) {
  if (typeof deps.queryTabs !== "function") {
    return { ok: false, error: "tab inventory is unavailable in this extension build" };
  }
  const [tabs, pin, foreground, focusedWindow] = await Promise.all([
    deps.queryTabs({}),
    typeof deps.getPinnedTab === "function" ? deps.getPinnedTab() : null,
    typeof deps.getForegroundTab === "function" ? deps.getForegroundTab() : null,
    typeof deps.getLastFocusedWindow === "function" ? deps.getLastFocusedWindow().catch(() => null) : null,
  ]);
  const idOrNull = (v) => (typeof v === "number" ? v : null);
  const focusedWindowId = idOrNull(focusedWindow?.id);
  const pinnedTabId = idOrNull(pin?.tabId);
  const foregroundTabId = idOrNull(foreground?.tabId);
  const summarized = (tabs || []).map((tab) => {
    const url = typeof tab.url === "string" ? tab.url : typeof tab.pendingUrl === "string" ? tab.pendingUrl : "";
    const self = isAppTab(deps, url);
    const usable = !self && isUsableUrl(url);
    let unusableReason = "URL unavailable; grant host access or tabs permission for metadata";
    if (self) unusableReason = "the Jarela app itself — not a browser-control target";
    else if (url) unusableReason = "unsupported URL";
    return {
      tab_id: tab.id,
      window_id: tab.windowId,
      index: tab.index,
      active: Boolean(tab.active),
      focused_window: focusedWindowId !== null && tab.windowId === focusedWindowId,
      pinned_target: pinnedTabId !== null && tab.id === pinnedTabId,
      foreground: foregroundTabId !== null && tab.id === foregroundTabId,
      title: typeof tab.title === "string" ? tab.title : "",
      url,
      host: hostOf(url),
      status: typeof tab.status === "string" ? tab.status : "unknown",
      usable,
      ...(self ? { self: true } : {}),
      ...(usable ? {} : { unusable_reason: unusableReason }),
    };
  }).filter((tab) => includeUnusable || tab.usable);
  return {
    ok: true,
    data: {
      tabs: summarized,
      total: summarized.length,
      current_tab_id: foregroundTabId ?? summarized.find((tab) => tab.active && tab.focused_window)?.tab_id ?? null,
      foreground_tab_id: foregroundTabId,
      pinned_tab_id: pinnedTabId,
    },
  };
}

async function activateTab(deps, tabId) {
  if (typeof deps.activateTab !== "function") {
    return { ok: false, error: "tab activation is unavailable in this extension build" };
  }
  // Refuse before focusing: activation itself steers the user away from the chat.
  if (typeof deps.getTab === "function") {
    try {
      const existing = await deps.getTab(tabId);
      if (existing && isAppTab(deps, existing.url)) return selfTabRefusal();
    } catch {
      // Missing tab — let activateTab report it.
    }
  }
  const tab = await deps.activateTab(tabId);
  if (!tab?.id) return { ok: false, error: `tab ${tabId} was not found` };
  if (typeof deps.focusWindow === "function" && typeof tab.windowId === "number") {
    await deps.focusWindow(tab.windowId);
  }
  return {
    ok: true,
    data: {
      tab_id: tab.id,
      window_id: tab.windowId,
      title: typeof tab.title === "string" ? tab.title : "",
      url: typeof tab.url === "string" ? tab.url : "",
      host: hostOf(tab.url),
      focused: true,
    },
  };
}

async function reportProgress(deps, command, phase) {
  if (!command?.cmd_id || typeof deps.reportProgress !== "function") return;
  try { await deps.reportProgress(command.cmd_id, phase); } catch { /* best-effort */ }
}

// Best-effort post-action snapshot when `auto_snapshot` is set, taken after
// the DOM settles (300ms quiet, 2s ceiling). Failures are swallowed: the
// action already succeeded and the agent can snapshot explicitly.
async function captureAutoSnapshot(deps, tabId, command) {
  if (!command || !command.auto_snapshot) return undefined;
  try {
    await execInTab(deps, tabId, pageWaitForDomIdleFn, [300, 2000], "MAIN");
    const snap = await execInTab(deps, tabId, pageSnapshotFn, [{ max_items: 80, include_hidden: false }]);
    return snap ? { ...snap, tab_id: tabId } : undefined;
  } catch {
    return undefined;
  }
}

// Targets resolve against the live page: a snapshot `ref` is the durable
// identity, `role` + `name` resolve through one fresh snapshot, and a miss
// refreshes the page map once and retries before reporting candidates.
function describeTarget(locator) {
  if (locator?.selector) return `selector \`${locator.selector}\``;
  if (locator?.role && locator?.name) return `${locator.role} "${locator.name}"`;
  if (typeof locator?.ref === "number") return `ref ${locator.ref}`;
  return "target";
}

// Strip transport fields so a page payload is only what the action needs.
function toPagePayload(command) {
  const { type, cmd_id, timeout_ms, enqueued_at, auto_snapshot, ...payload } = command ?? {};
  return payload;
}

// A silent no-op (page script returned nothing) must never read as "no
// element matched" — that sends the agent hunting a selector bug.
function actError(command, result) {
  if (result?.reason === "no_result") {
    return result.hint || "the page script returned nothing — reload the extension and retry";
  }
  if (result?.reason === "option_not_found") {
    return `no option matched the supplied value in ${describeTarget(command)}`;
  }
  return `no element matched ${describeTarget(command)}`;
}

function isHttpUrl(value) {
  try {
    return ["http:", "https:"].includes(new URL(value).protocol);
  } catch {
    return false;
  }
}

function snapshotInTab(deps, tabId, opts = {}) {
  return execInTab(deps, tabId, pageSnapshotFn, [{ ...SNAPSHOT_DEFAULTS, ...opts }]);
}

const interactiveItems = (snapshot) => (Array.isArray(snapshot?.interactive) ? snapshot.interactive : []);

function findInteractive(snapshot, { role, name } = {}) {
  const items = interactiveItems(snapshot);
  const pool = role ? items.filter((item) => item.role === role) : items;
  if (pool.length === 0) return null;
  const want = typeof name === "string" ? name.trim().toLowerCase() : "";
  if (!want) return pool.length === 1 ? pool[0] : null;
  return pool.find((item) => String(item.name || "").trim().toLowerCase() === want)
    ?? pool.find((item) => String(item.name || "").toLowerCase().includes(want))
    ?? null;
}

function candidateList(snapshot, limit = 8) {
  return interactiveItems(snapshot).slice(0, limit).map((item) => ({ ref: item.ref, role: item.role, name: item.name }));
}

function needsNameResolution(locator) {
  return typeof locator?.ref !== "number" && !locator?.selector && Boolean(locator?.role) && Boolean(locator?.name);
}

// Turn name-based locators into refs, paying for at most one snapshot.
async function preparePayload(deps, tabId, action, payload, snapshot) {
  const effective = { ...payload };
  let snap = snapshot ?? null;
  const refOf = (locator) => {
    const hit = findInteractive(snap, locator);
    return typeof hit?.ref === "number" ? hit.ref : undefined;
  };

  if (action === "fill_many") {
    const fields = Array.isArray(effective.fields) ? effective.fields : [];
    if (fields.some(needsNameResolution)) {
      snap = snap ?? await snapshotInTab(deps, tabId);
      effective.fields = fields.map((locator) => {
        if (!needsNameResolution(locator) || !snap) return locator;
        const ref = refOf(locator);
        return ref === undefined ? locator : { ...locator, ref };
      });
      if (needsNameResolution(effective)) {
        const ref = refOf(effective);
        if (ref !== undefined) effective.submit_ref = ref;
      }
    }
  } else if (needsNameResolution(effective)) {
    snap = snap ?? await snapshotInTab(deps, tabId);
    const ref = refOf(effective);
    if (ref !== undefined) effective.ref = ref;
  }
  return { effective, snapshot: snap };
}

function isRetryableMiss(result) {
  return result?.matched === false && ["stale_ref", "no_match", "needs_snapshot"].includes(result.reason);
}

async function runAct(deps, tabId, action, payload) {
  const first = await preparePayload(deps, tabId, action, payload);
  const result = await execInTab(deps, tabId, pageActFn, [action, first.effective]);
  if (result === undefined) {
    // What a closed-over module reference looks like from here.
    return {
      result: {
        matched: false,
        action,
        reason: "no_result",
        hint: "the page script returned nothing — reload the extension so the service worker picks up its current code",
      },
      snapshot: first.snapshot,
    };
  }
  if (!isRetryableMiss(result)) return { result, snapshot: first.snapshot };

  // One recovery attempt: a stale ref reports what it used to be, so the
  // fresh page map can re-find the same control by accessible name.
  const fresh = await snapshotInTab(deps, tabId);
  const hint = result?.stale && result.stale.role && result.stale.name ? result.stale : payload;
  const second = await preparePayload(deps, tabId, action, hint, fresh);
  if (JSON.stringify(second.effective) === JSON.stringify(first.effective)) {
    return { result: { ...result, candidates: candidateList(fresh) }, snapshot: fresh };
  }
  const retried = await execInTab(deps, tabId, pageActFn, [action, second.effective]);
  return {
    result: retried?.matched
      ? { ...retried, recovered: true }
      : { ...retried, recovered: true, candidates: candidateList(fresh) },
    snapshot: fresh,
  };
}

async function navigateTab(deps, tab, command) {
  if (command.to === "back" || command.to === "forward") {
    const navigateHistory = command.to === "back" ? deps.goBack : deps.goForward;
    if (typeof navigateHistory !== "function") {
      return `history ${command.to} is unavailable in this extension build`;
    }
    await navigateHistory(tab.id);
  } else if (command.to === "reload") {
    if (typeof deps.reloadTab !== "function") return "reload is unavailable in this extension build";
    await deps.reloadTab(tab.id);
  } else {
    if (!isHttpUrl(command.url)) return "only http and https URLs can be opened";
    await deps.updateTab({ tabId: tab.id, url: command.url });
  }
  return null;
}

async function runNavigate(deps, tab, command, timeout) {
  if (!command.url && !command.to) return { ok: false, error: "navigate needs `url` or `to`" };
  await reportProgress(deps, command, "navigating");
  const refused = await navigateTab(deps, tab, command);
  if (refused) return { ok: false, error: refused };
  if (deps.waitTabLoaded) {
    await reportProgress(deps, command, "waiting_for_load");
    await deps.waitTabLoaded(tab.id, timeout);
  }
  const getTab = () => (typeof deps.getTab === "function" ? deps.getTab(tab.id).catch(() => null) : null);
  const loaded = await getTab();
  if (loaded && (loaded.status === "unloaded" || loaded.discarded === true)) {
    return {
      ok: false,
      error: `tab ${loaded.status === "unloaded" ? "crashed" : "was discarded"} during navigation — retry after reopening the page`,
      data: { tab_id: tab.id, status: loaded.status ?? "unknown", discarded: Boolean(loaded.discarded) },
    };
  }
  if (command.wait_for_selector) {
    await reportProgress(deps, command, "waiting_for_selector");
    const found = await execInTab(deps, tab.id, pageWaitForSelectorFn, [
      command.wait_for_selector,
      Math.min(timeout, 15_000),
    ], "MAIN");
    if (!found?.found) {
      return { ok: false, error: `wait_for_selector \`${command.wait_for_selector}\` not found within ${timeout}ms` };
    }
  }
  const after = await getTab();
  return { ok: true, url: after?.url ?? command.url ?? null };
}

async function runExpect(deps, tabId, expect, timeout) {
  if (!expect) return { met: true };
  const budget = expect.timeout_ms ?? Math.min(timeout, 15_000);
  let opts = null;
  if (expect.selector) opts = { for: "selector", selector: expect.selector };
  else if (expect.text) opts = { for: "text", text: expect.text };
  else if (expect.url) opts = { for: "url", url: expect.url };
  else if (expect.idle) opts = { for: "idle", quiet_ms: 500 };
  if (!opts) return { met: true };
  const waited = await execInTab(deps, tabId, pageWaitFn, [{ ...opts, timeout_ms: budget }]);
  return waited?.matched
    ? { met: true, waited_ms: waited.waited_ms }
    : { met: false, waited_ms: waited?.waited_ms ?? budget };
}

async function runBatchAction(deps, tab, step, timeout) {
  if (step.action === "navigate") {
    const nav = await runNavigate(deps, tab, { url: step.url, to: step.to }, timeout);
    return nav.ok ? null : { ok: false, error: nav.error };
  }
  if (step.action === "wait") {
    const waited = await execInTab(deps, tab.id, pageWaitFn, [{
      for: step.for ?? "time",
      selector: step.selector,
      text: step.text,
      url: step.url,
      timeout_ms: step.timeout_ms ?? Math.min(timeout, 15_000),
    }]);
    return waited?.matched ? null : { ok: false, error: `wait for ${step.for ?? "time"} timed out`, data: waited };
  }
  if (step.action === "scroll" && (step.to === "top" || step.to === "bottom")) {
    await execInTab(deps, tab.id, pageScrollFn, [step.selector ?? null, step.to]);
    return null;
  }
  const { result } = await runAct(deps, tab.id, step.action, step);
  return result?.matched ? null : { ok: false, error: actError(step, result), data: result };
}

async function runBatchStep(deps, tab, step, timeout) {
  try {
    const failed = await runBatchAction(deps, tab, step, timeout);
    if (failed) return failed;
    const expectation = await runExpect(deps, tab.id, step.expect, timeout);
    if (!expectation.met) {
      return { ok: false, error: "expectation not met", expect: step.expect, waited_ms: expectation.waited_ms };
    }
    return { ok: true };
  } catch (err) {
    return { ok: false, error: errorMessage(err) };
  }
}

async function runBatch(deps, tab, command, timeout) {
  const outcomes = [];
  let halted = null;
  for (const [index, step] of command.steps.entries()) {
    if (halted !== null) {
      outcomes.push({ index, action: step.action, ok: false, skipped: true, error: NOT_EXECUTED });
      continue;
    }
    await reportProgress(deps, command, `step_${index + 1}`);
    const outcome = await runBatchStep(deps, tab, step, timeout);
    outcomes.push({ index, action: step.action, ...outcome });
    if (!outcome.ok) halted = index;
  }
  await reportProgress(deps, command, "snapshotting");
  const snapshot = await captureAutoSnapshot(deps, tab.id, { auto_snapshot: true });
  return {
    ok: halted === null,
    ...(halted === null
      ? {}
      : { error: `step ${halted} (${command.steps[halted].action}): ${outcomes[halted].error}` }),
    data: withSnapshot({ steps: outcomes, halted_at: halted }, snapshot),
  };
}

async function runActCommand(deps, tab, command) {
  const action = command.type;
  await reportProgress(deps, command, ACT_PHASES[action]);
  const { result } = await runAct(deps, tab.id, action, toPagePayload(command));
  if (!result?.matched) {
    if (action !== "fill_many" || result?.reason === "no_result") {
      return { ok: false, error: actError(command, result), data: result };
    }
    const failed = Array.isArray(result?.fields) ? result.fields.filter((field) => !field.matched) : [];
    return {
      ok: false,
      error: failed.length > 0
        ? `${failed.length} of ${result.total ?? command.fields.length} fields did not match`
        : "no fillable elements matched the supplied fields",
      data: result,
    };
  }
  return { ok: true, data: withSnapshot(result, await captureAutoSnapshot(deps, tab.id, command)) };
}

// captureVisibleTab only sees a window's *active* tab, so a background target
// is activated for the capture and the user's tab is put back afterwards.
async function captureTab(deps, tab, format) {
  let restoredTabId = null;
  if (tab.active === false && typeof deps.activateTab === "function") {
    try {
      const [previous] = await deps.queryTabs({ windowId: tab.windowId, active: true });
      if (previous?.id && previous.id !== tab.id) restoredTabId = previous.id;
      await deps.activateTab(tab.id);
      await new Promise((resolve) => setTimeout(resolve, 120));
    } catch { /* capture will fail with its own error */ }
  }
  try {
    return { dataUrl: await deps.captureVisibleTab(tab.windowId ?? undefined, { format }), restoredTabId };
  } catch (error) {
    return { error, restoredTabId };
  } finally {
    if (restoredTabId !== null) {
      try { await deps.activateTab(restoredTabId); } catch { /* best-effort */ }
    }
  }
}

async function runScreenshot(deps, tab, command) {
  await reportProgress(deps, command, "screenshotting");
  let bounds = null;
  if (command.selector || typeof command.ref === "number") {
    bounds = await execInTab(deps, tab.id, pageBoundsForTargetFn, [{ ref: command.ref, selector: command.selector }]);
    if (!bounds?.matched) return { ok: false, error: `no element matched ${describeTarget(command)}` };
  }
  const format = command.format === "jpeg" ? "jpeg" : "png";
  const { dataUrl, error, restoredTabId } = await captureTab(deps, tab, format);
  if (error) {
    const raw = errorMessage(error);
    const host = hostOf(tab.url);
    // Capture needs activeTab (a user gesture) or host access; say so
    // instead of surfacing a bare Chrome error.
    if (/activeTab|<all_urls>|permission/i.test(raw)) {
      return {
        ok: false,
        error:
          `Chrome will not let the extension capture ${host || "this tab"} without host access. ` +
          `Grant host access for ${host || "that site"} in the Jarela extension options, then retry.`,
        data: { needs_permission: "host", host: host || null, raw },
      };
    }
    throw error;
  }
  const commaIdx = dataUrl.indexOf(",");
  const base64Full = commaIdx >= 0 ? dataUrl.slice(commaIdx + 1) : dataUrl;
  let base64 = base64Full;
  let cropped = false;
  if (bounds && deps.cropPngBase64) {
    try {
      base64 = await deps.cropPngBase64(base64Full, bounds, format);
      cropped = true;
    } catch {
      // Fall back to the full viewport rather than failing.
    }
  }
  return {
    ok: true,
    data: {
      base64,
      media_type: format === "jpeg" ? "image/jpeg" : "image/png",
      cropped,
      captured_tab_id: tab.id,
      activated_for_capture: restoredTabId !== null,
      // captureVisibleTab cannot see beyond the viewport.
      full_page: false,
      ...(command.full_page ? { full_page_unavailable: "raise the window or capture a selector instead" } : {}),
    },
  };
}

async function runCommand(deps, tab, command, timeout) {
  switch (command.type) {
    case "navigate": {
      const nav = await runNavigate(deps, tab, command, timeout);
      if (!nav.ok) return nav;
      await reportProgress(deps, command, "snapshotting");
      const snapshot = await captureAutoSnapshot(deps, tab.id, command);
      return { ok: true, data: withSnapshot({ tab_id: tab.id, url: nav.url }, snapshot) };
    }
    case "click":
    case "press":
    case "fill":
    case "fill_many":
      return runActCommand(deps, tab, command);
    case "scroll": {
      if (command.to === "into-view") {
        const { result } = await runAct(deps, tab.id, "scroll", toPagePayload(command));
        if (!result?.matched) return { ok: false, error: actError(command, result), data: result };
        return { ok: true, data: result };
      }
      return { ok: true, data: await execInTab(deps, tab.id, pageScrollFn, [command.selector ?? null, command.to]) };
    }
    case "wait": {
      await reportProgress(deps, command, "waiting");
      const waited = await execInTab(deps, tab.id, pageWaitFn, [{
        for: command.for,
        selector: command.selector,
        text: command.text,
        url: command.url,
        quiet_ms: command.quiet_ms,
        timeout_ms: command.timeout_ms ?? timeout,
      }]);
      if (waited?.matched) return { ok: true, data: waited };
      return {
        ok: false,
        error: `wait for ${command.for} timed out after ${waited?.waited_ms ?? timeout}ms`,
        data: waited,
      };
    }
    case "batch":
      return runBatch(deps, tab, command, timeout);
    case "extract": {
      await reportProgress(deps, command, "extracting");
      const result = await execInTab(deps, tab.id, pageExtractFn, [
        command.selector ?? null,
        command.format ?? "text",
        command.max_chars ?? null,
        command.offset ?? 0,
      ]);
      if (!result?.matched) {
        return { ok: false, error: `no element matched selector \`${command.selector ?? ""}\`` };
      }
      return { ok: true, data: result };
    }
    case "snapshot": {
      await reportProgress(deps, command, "snapshotting");
      const result = await snapshotInTab(deps, tab.id, {
        max_items: command.max_items ?? 80,
        include_hidden: command.include_hidden ?? false,
        filter: command.filter ?? "interactive",
        depth: command.depth,
        ref: command.ref,
        max_chars: command.max_chars,
      });
      if (!result) return { ok: false, error: "page snapshot returned no data" };
      return { ok: true, data: { ...result, tab_id: tab.id } };
    }
    case "screenshot":
      return runScreenshot(deps, tab, command);
    default:
      return { ok: false, error: `unknown command type \`${command.type}\`` };
  }
}

// Run a command against the target tab: `{ ok, data }` or `{ ok: false, error }`.
export async function dispatchCommand(deps, command) {
  if (!command || typeof command !== "object") {
    return { ok: false, error: "invalid command" };
  }
  if (command.type === "tabs") return listTabs(deps, command.include_unusable ?? false);
  if (command.type === "activate_tab") return activateTab(deps, command.tab_id);

  const { tab, reason } = await resolveTab(deps);
  if (!tab) return { ok: false, error: reason };
  // Every command type is refused on the app tab, not just navigate.
  if (isAppTab(deps, tab.url)) return selfTabRefusal();

  try {
    return await runCommand(deps, tab, command, command.timeout_ms ?? DEFAULT_TIMEOUT_MS);
  } catch (err) {
    return { ok: false, error: errorMessage(err) };
  }
}
