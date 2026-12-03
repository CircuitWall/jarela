// Page-side field operations for the fill/rewrite menu. `runFieldOperation`
// is injected with chrome.scripting.executeScript, so it must stay
// self-contained (no module-scope references).
function runFieldOperation(operation, value) {
  const TEXT_INPUT = /^(text|search|email|url|tel)$/i;
  const MARK = "data-jarela-fill-target";

  function roots() {
    const found = [document];
    for (let index = 0; index < found.length; index++) {
      for (const element of found[index].querySelectorAll("*")) {
        if (element.shadowRoot) found.push(element.shadowRoot);
      }
    }
    return found;
  }

  function queryAll(selector) {
    return roots().flatMap((root) => [...root.querySelectorAll(selector)]);
  }

  function isEditable(element) {
    if (element instanceof HTMLTextAreaElement) return true;
    if (element instanceof HTMLInputElement) return TEXT_INPUT.test(element.type || "text");
    return Boolean(element?.isContentEditable);
  }

  function isTextField(element) {
    return element instanceof HTMLTextAreaElement || (element instanceof HTMLInputElement && TEXT_INPUT.test(element.type || "text"));
  }

  function normalizeText(v, max = 5000) {
    return (v || "").replace(/\s+/g, " ").trim().slice(0, max);
  }

  function findTarget() {
    const pinned = queryAll(`[${MARK}]`).find(isEditable);
    if (pinned) return pinned;
    let active = document.activeElement;
    while (active?.shadowRoot?.activeElement) active = active.shadowRoot.activeElement;
    if (isEditable(active)) return active;
    const editableParent = active?.closest?.("[contenteditable=''], [contenteditable='true']");
    if (isEditable(editableParent)) return editableParent;
    const dialog = queryAll("[role='dialog'], dialog[open]")[0];
    const field = dialog?.querySelector("textarea, input[type='text'], input[type='search'], input[type='email'], input[type='url'], input[type='tel'], [contenteditable=''], [contenteditable='true']");
    return isEditable(field) ? field : null;
  }

  function unmark(n) {
    n.removeAttribute(MARK);
    delete n.dataset?.jarelaFillStart;
    delete n.dataset?.jarelaFillEnd;
    delete n.dataset?.jarelaFillCaretOffset;
    delete n.dataset?.jarelaFillCaretEndOffset;
  }

  function clear() {
    queryAll(`[${MARK}]`).forEach(unmark);
    queryAll("[data-jarela-fill-caret]").forEach((n) => n.remove());
  }

  // Pin the focused editable (reusing an earlier mark if the menu stole focus)
  // and record the selection range on its dataset, which survives framework
  // reconciliation where a marker <span> would be stripped. Contenteditable
  // offsets are text offsets from the editable's start, so multi-paragraph
  // selections work. `original` is empty for a collapsed selection.
  function capture() {
    const sel = window.getSelection?.();
    const trimmedSelection = (sel?.toString() || "").trim();
    const el = findTarget();
    if (!isEditable(el)) {
      return trimmedSelection ? { hasField: false, original: trimmedSelection } : null;
    }

    queryAll(`[${MARK}]`).forEach((n) => { if (n !== el) unmark(n); });
    queryAll("[data-jarela-fill-caret]").forEach((n) => n.remove());
    el.setAttribute(MARK, "1");

    let original = "";
    if (isTextField(el)) {
      const s = Number(el.selectionStart ?? el.value.length);
      const e = Number(el.selectionEnd ?? el.value.length);
      el.dataset.jarelaFillStart = String(s);
      el.dataset.jarelaFillEnd = String(e);
      if (s !== e) original = String(el.value || "").slice(Math.min(s, e), Math.max(s, e));
    } else if (el.isContentEditable) {
      try {
        const doc = el.ownerDocument || document;
        const range = sel && sel.rangeCount > 0 ? sel.getRangeAt(0) : null;
        if (range && el.contains(range.startContainer) && el.contains(range.endContainer)) {
          const offsetFromStart = (container, offsetInContainer) => {
            const r = doc.createRange();
            r.selectNodeContents(el);
            r.setEnd(container, offsetInContainer);
            return r.toString().length;
          };
          const startOffset = offsetFromStart(range.startContainer, range.startOffset);
          const endOffset = offsetFromStart(range.endContainer, range.endOffset);
          el.dataset.jarelaFillCaretOffset = String(startOffset);
          el.dataset.jarelaFillCaretEndOffset = String(endOffset);
          if (startOffset !== endOffset) original = range.toString();
        }
      } catch {
        // Best-effort — fall back to end-of-field insertion.
      }
    }
    return { hasField: true, original };
  }

  // Largest ancestor with "reasonable" text (200..20000 chars): the thread
  // around a reply box, stopping short of containers holding the page chrome.
  function findScope(field) {
    let best = null;
    for (let node = field?.parentElement || null; node && node !== document.body; node = node.parentElement) {
      const len = (node.innerText || "").trim().length;
      if (len > 20000) break;
      if (len >= 200) best = node;
    }
    return best;
  }

  // Scope text minus the field's own draft; keep the tail when truncating,
  // since the message being replied to sits closest to the reply box.
  function scopeText(scope, field, max = 6000) {
    if (!scope) return "";
    let raw = scope.innerText || "";
    let draft = "";
    if (isTextField(field)) draft = String(field.value || "");
    else if (field?.isContentEditable) draft = field.innerText || "";
    if (draft && draft.trim().length > 0 && raw.includes(draft)) raw = raw.split(draft).join(" ");
    const cleaned = raw.replace(/\s+/g, " ").trim();
    return cleaned.length <= max ? cleaned : "... " + cleaned.slice(-max);
  }

  function labelOf(field) {
    return field.id
      ? document.querySelector(`label[for="${CSS.escape(field.id)}"]`)?.textContent
      : field.closest("label")?.textContent;
  }

  // Coarse hint of what the field is for; the model also gets the raw
  // signals and may override it, but an explicit kind keeps styles consistent.
  function detectFieldKind(field, hostName) {
    if (!field) return "";
    const tag = (field.tagName || "").toLowerCase();
    const type = (field.type || "").toLowerCase();
    const role = (field.getAttribute?.("role") || "").toLowerCase();
    const label = String(
      (field.id ? document.querySelector(`label[for="${CSS.escape(field.id)}"]`)?.textContent : "")
      || field.closest?.("label")?.textContent
      || field.getAttribute?.("aria-label")
      || field.placeholder
      || field.name
      || "",
    ).toLowerCase();
    const host = (hostName || "").toLowerCase();

    if (type === "search" || role === "searchbox" || /\bsearch\b|\bquery\b/.test(label)) return "search query";
    const byType = { email: "email address", url: "url", tel: "phone number", number: "numeric value", password: "password" };
    if (Object.hasOwn(byType, type)) return byType[type];

    const emailHost = /(^|\.)mail\.google\.com$|(^|\.)outlook\.(live|office)\.com$|(^|\.)mail\.yahoo\.com$|(^|\.)proton\.me$/.test(host);
    const isLongForm = tag === "textarea" || field.isContentEditable;

    if (emailHost && isLongForm) return "email reply";
    if (emailHost && /subject/.test(label)) return "email subject";
    if (/(^|\.)github\.com$/.test(host) && isLongForm) return "github comment";
    if (/(^|\.)(x|twitter)\.com$|(^|\.)linkedin\.com$/.test(host) && isLongForm) return "social post";
    if (/(^|\.)slack\.com$|(^|\.)discord\.com$/.test(host) && isLongForm) return "chat message";
    if (/(^|\.)reddit\.com$|(^|\.)stackoverflow\.com$/.test(host) && isLongForm) return "forum post";

    if (/reply|response/.test(label)) return "reply";
    if (/comment/.test(label)) return "comment";
    if (/message|chat|send/.test(label) && isLongForm) return "chat message";
    if (/subject|title|headline/.test(label)) return "short title";
    if (/description|bio|about/.test(label) && isLongForm) return "description";

    if (isLongForm) return "long-form text";
    if (tag === "input") return "short form field";
    return "";
  }

  function describeTarget(target) {
    const placeholder = "placeholder" in target ? String(target.placeholder || "") : "";
    const name = "name" in target ? String(target.name || "") : "";
    const aria = target.getAttribute?.("aria-label") || "";
    const tag = (target.tagName || "").toLowerCase();
    const type = "type" in target ? String(target.type || "") : "";
    const role = target.getAttribute?.("role") || "";
    const maxlen = "maxLength" in target && Number(target.maxLength) > 0 ? Number(target.maxLength) : 0;
    const kind = detectFieldKind(target, location.host);
    return [
      kind ? `Field kind: ${kind}` : "",
      `Field tag: ${tag}${target.isContentEditable ? " (contenteditable)" : ""}`,
      type ? `Field type: ${type}` : "",
      role ? `Field role: ${role}` : "",
      maxlen ? `Field maxlength: ${maxlen}` : "",
      `Field label: ${normalizeText(labelOf(target) || "", 200)}`,
      `Field name: ${normalizeText(name, 120)}`,
      `Field placeholder: ${normalizeText(placeholder, 200)}`,
      `Field aria-label: ${normalizeText(aria, 200)}`,
    ].filter((line) => line && !line.endsWith(": ")).join("\n");
  }

  function context(selectedTextOverride) {
    const target = findTarget();
    let selectedText = normalizeText(selectedTextOverride || "", 3000);
    if (!selectedText) {
      if (isTextField(target)) {
        const start = Number(target.selectionStart ?? 0);
        const end = Number(target.selectionEnd ?? 0);
        selectedText = normalizeText(String(target.value || "").slice(Math.min(start, end), Math.max(start, end)), 3000);
      } else {
        selectedText = normalizeText(window.getSelection?.()?.toString() || "", 3000);
      }
    }

    const h1 = normalizeText(document.querySelector("h1")?.textContent || "", 300);
    const h2 = normalizeText(document.querySelector("h2")?.textContent || "", 300);
    const meta = normalizeText(document.querySelector('meta[name="description"]')?.getAttribute("content") || "", 400);
    const pageContext = [
      `Host: ${location.host}`,
      h1 ? `Main heading: ${h1}` : "",
      h2 ? `Secondary heading: ${h2}` : "",
      meta ? `Meta description: ${meta}` : "",
      target ? describeTarget(target) : "",
    ].filter(Boolean).join("\n");

    // Primary text: explicit selection, else the field's scope, else the page
    // body (context-menu fill on a passive region with no focused field).
    let text;
    if (selectedText) text = selectedText;
    else if (target) text = scopeText(findScope(target), target) || "";
    else text = normalizeText(document.body?.innerText || "", 5000);
    return { url: location.href, title: document.title, text, page_context: pageContext, has_target: Boolean(target) };
  }

  // Place a range at saved text offsets; clamps to the end if the text shrank.
  function restoreRange(active, range) {
    const savedStart = active.dataset?.jarelaFillCaretOffset;
    const savedEnd = active.dataset?.jarelaFillCaretEndOffset ?? savedStart;
    let placedStart = false;
    let placedEnd = false;
    if (savedStart !== undefined) {
      const startTarget = Number(savedStart);
      const endTarget = Number(savedEnd);
      const walker = document.createTreeWalker(active, NodeFilter.SHOW_TEXT);
      let n;
      let acc = 0;
      while ((n = walker.nextNode())) {
        const len = (n.nodeValue || "").length;
        if (!placedStart && startTarget <= acc + len) {
          range.setStart(n, startTarget - acc);
          placedStart = true;
        }
        if (!placedEnd && endTarget <= acc + len) {
          range.setEnd(n, endTarget - acc);
          placedEnd = true;
        }
        if (placedStart && placedEnd) break;
        acc += len;
      }
    }
    if (!placedStart || !placedEnd) {
      range.selectNodeContents(active);
      range.collapse(false);
    }
  }

  function fill(nextText) {
    const active = findTarget();
    if (!active) return { ok: false, reason: "No focused field" };

    if (isTextField(active)) {
      active.focus();
      // Prefer the range saved at mark time: the menu + round-trip blur the
      // field, after which selectionStart/End reset to the end.
      const savedStart = active.dataset?.jarelaFillStart;
      const savedEnd = active.dataset?.jarelaFillEnd;
      const start = savedStart !== undefined ? Number(savedStart) : Number(active.selectionStart ?? active.value.length);
      const end = savedEnd !== undefined ? Number(savedEnd) : Number(active.selectionEnd ?? active.value.length);
      const left = active.value.slice(0, Math.min(start, end));
      const right = active.value.slice(Math.max(start, end));
      active.value = `${left}${nextText}${right}`;
      const cursor = left.length + nextText.length;
      active.selectionStart = cursor;
      active.selectionEnd = cursor;
      active.dispatchEvent(new Event("input", { bubbles: true }));
      active.dispatchEvent(new Event("change", { bubbles: true }));
      return { ok: true };
    }

    if (active.isContentEditable) {
      active.focus();
      // Restore the saved range so insertText REPLACES the selected text.
      try {
        const sel = window.getSelection();
        const range = document.createRange();
        restoreRange(active, range);
        sel?.removeAllRanges();
        sel?.addRange(range);
      } catch {
        // Selection APIs throw inside detached frames; fall through to insertText.
      }
      delete active.dataset?.jarelaFillCaretOffset;
      delete active.dataset?.jarelaFillCaretEndOffset;
      if (!document.execCommand("insertText", false, nextText)) {
        // No-op in some shadow roots / custom editors: append and still notify the framework.
        active.textContent = `${active.textContent || ""}${nextText}`;
      }
      active.dispatchEvent(new Event("input", { bubbles: true }));
      return { ok: true };
    }

    return { ok: false, reason: "Focused element is not editable" };
  }

  function show() {
    const active = findTarget();
    if (!active || typeof active.getBoundingClientRect !== "function") return;
    const rect = active.getBoundingClientRect();
    document.getElementById("jarela-fill-spinner")?.remove();
    const el = document.createElement("div");
    el.id = "jarela-fill-spinner";
    el.innerHTML = '<svg viewBox="0 0 14 14"><circle cx="7" cy="7" r="5.5"/></svg>';
    el.style.top = `${Math.max(2, rect.top + 4)}px`;
    el.style.left = `${Math.max(2, rect.right - 22)}px`;
    document.body.appendChild(el);
  }

  function hide() {
    document.getElementById("jarela-fill-spinner")?.remove();
  }

  const handlers = { capture, clear, context, fill, show, hide };
  return handlers[operation](value);
}

function frameTarget(tabId, frameId) {
  return typeof frameId === "number" ? { tabId, frameIds: [frameId] } : { tabId };
}

async function runInFrame(tabId, frameId, ...args) {
  const [{ result }] = await chrome.scripting.executeScript({
    target: frameTarget(tabId, frameId),
    args,
    func: runFieldOperation,
  });
  return result;
}

export async function copyTextToClipboard(tabId, text) {
  const [{ result }] = await chrome.scripting.executeScript({
    target: { tabId },
    args: [text],
    func: async (value) => {
      try {
        await navigator.clipboard.writeText(value);
        return { ok: true };
      } catch {
        try {
          const ta = document.createElement("textarea");
          ta.value = value;
          ta.style.position = "fixed";
          ta.style.left = "-9999px";
          ta.style.top = "0";
          document.body.appendChild(ta);
          ta.focus();
          ta.select();
          const copied = document.execCommand("copy");
          ta.remove();
          return { ok: copied };
        } catch {
          return { ok: false };
        }
      }
    },
  });
  return Boolean(result?.ok);
}

// One pass over every same-origin frame: pin the focused editable and/or
// snapshot the selection. Returns { ok, frameId, hasField, original },
// preferring the first frame with an editable, else the longest selection.
export async function captureField(tabId) {
  let results;
  try {
    results = await chrome.scripting.executeScript({
      target: { tabId, allFrames: true },
      args: ["capture"],
      func: runFieldOperation,
    });
  } catch {
    return { ok: false };
  }

  let fieldHit = null;
  let selHit = null;
  for (const r of results || []) {
    const v = r?.result;
    if (!v) continue;
    if (v.hasField) {
      if (!fieldHit) fieldHit = { ...v, frameId: r.frameId ?? 0 };
    } else if (!selHit || (v.original?.length ?? 0) > (selHit.original?.length ?? 0)) {
      selHit = { ...v, frameId: r.frameId ?? 0 };
    }
  }
  const winner = fieldHit || selHit;
  return winner ? { ok: true, ...winner } : { ok: false };
}

export async function clearFillTarget(tabId, frameId) {
  try {
    await runInFrame(tabId, frameId, "clear");
  } catch {
    // Tab/frame may be gone — nothing to clean up.
  }
}

export function getFillContext(tabId, frameId, selectionOverride) {
  return runInFrame(tabId, frameId, "context", selectionOverride ?? "");
}

export function fillFocusedField(tabId, frameId, value) {
  return runInFrame(tabId, frameId, "fill", value);
}

// Small spinner anchored to the focused field while a fill turn runs
// (mirrors the chat CountdownRing geometry: r=5.5 in a 14×14 viewBox).
export async function showFillSpinner(tabId, frameId) {
  try {
    await chrome.scripting.insertCSS({
      target: frameTarget(tabId, frameId),
      css: `
        #jarela-fill-spinner { position: fixed; z-index: 2147483647; pointer-events: none;
          width: 18px; height: 18px; border-radius: 50%;
          background: rgba(15, 23, 42, 0.92); box-shadow: 0 1px 4px rgba(0,0,0,0.4);
          display: flex; align-items: center; justify-content: center; }
        #jarela-fill-spinner svg { width: 14px; height: 14px; animation: jarela-fill-spin 1s linear infinite; }
        #jarela-fill-spinner circle { fill: none; stroke: #818cf8; stroke-width: 1.5;
          stroke-linecap: round; stroke-dasharray: 8.6 26; }
        @keyframes jarela-fill-spin { to { transform: rotate(360deg); } }
        @media (prefers-reduced-motion: reduce) { #jarela-fill-spinner svg { animation: none; } }
      `,
    });
    await runInFrame(tabId, frameId, "show");
  } catch (err) {
    console.warn("[jarela] showFillSpinner failed:", err);
  }
}

export async function hideFillSpinner(tabId, frameId) {
  try {
    await runInFrame(tabId, frameId, "hide");
  } catch {
    // Tab may have navigated away — nothing to clean up.
  }
}
