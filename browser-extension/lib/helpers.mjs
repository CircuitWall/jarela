// Pure helpers shared by the content script, the service worker and the unit
// tests (content.js imports this via `chrome.runtime.getURL`). No chrome.* here.

// CSS selector path from an element up to an ancestor with an id or the root:
// same-tag siblings get :nth-of-type, a lone leaf class is kept for
// legibility. The path is for the agent to read, not to re-find the element.
// Tests pass plain objects with `_prev` / `_next` sibling tag-name arrays.
export function buildCssSelector(el) {
  if (!el) return "";
  if (el.id) return `#${el.id}`;
  const segments = [];
  for (let cur = el; cur; cur = cur.parentElement) {
    if (cur.id) {
      segments.unshift(`#${cur.id}`);
      break;
    }
    let segment = (cur.tagName ?? "").toLowerCase();
    const sameTagBefore = countSameTag(cur._prev ?? siblingTags(cur, "previousElementSibling"), cur.tagName);
    const sameTagAfter = countSameTag(cur._next ?? siblingTags(cur, "nextElementSibling"), cur.tagName);
    if (sameTagBefore + sameTagAfter > 0) {
      segment += `:nth-of-type(${sameTagBefore + 1})`;
    } else if (cur.classList && cur.classList.length === 1 && segments.length === 0) {
      segment += `.${cur.classList[0]}`;
    }
    segments.unshift(segment);
  }
  return segments.join(" > ");
}

function countSameTag(siblings, tagName) {
  if (!siblings || !tagName) return 0;
  const target = tagName.toUpperCase();
  return siblings.filter((t) => (t ?? "").toUpperCase() === target).length;
}

function siblingTags(el, direction) {
  const out = [];
  for (let s = el?.[direction]; s; s = s[direction]) out.push(s.tagName);
  return out;
}

// Omit absent optional fields so the server's zod `optional()` accepts them.
export function composePayload({ url, title, selector, tagName, text, capturedAt, screenshot, screenshotMediaType }) {
  const p = { url, text, capturedAt };
  const t = typeof title === "string" ? title.trim() : "";
  if (t) p.title = t;
  if (selector) p.selector = selector;
  if (tagName) p.tagName = tagName;
  if (typeof screenshot === "string" && screenshot.length > 0) {
    p.screenshot = screenshot;
    if (typeof screenshotMediaType === "string" && screenshotMediaType.length > 0) {
      p.screenshotMediaType = screenshotMediaType;
    }
  }
  return p;
}

// Crop a region of a decoded image to base64 (null when no 2d context).
// Encodes in chunks so large images don't exhaust the call stack.
export async function cropBitmapToBase64(bitmap, x, y, w, h, type) {
  const canvas = new OffscreenCanvas(w, h);
  const ctx = canvas.getContext("2d");
  if (!ctx) return null;
  ctx.drawImage(bitmap, x, y, w, h, 0, 0, w, h);
  const bytes = new Uint8Array(await (await canvas.convertToBlob({ type })).arrayBuffer());
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) {
    bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  }
  return btoa(bin);
}
