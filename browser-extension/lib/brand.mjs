// Brand identity: the single source of every user-visible product string.
// `scripts/build-extension.mjs` regenerates the BRAND literal from an optional
// `brand.json`, so keep its shape stable and its values plain literals.
// Internal identifiers (storage keys, DOM ids, CSS classes) stay `jarela*`
// on purpose: renaming them would orphan stored config and injected styles.

export const BRAND = Object.freeze({
  name: "Jarela",
  shortName: "Jarela",
  description:
    "Browser companion for Jarela: pick page elements, fill fields, rewrite text, and open the side panel.",
  // Mirrors the --brand-accent fallback in content.css.
  accentColor: "#3b82f6",
});

// Upstream credit; never templated by the build (mirrors lib/env/app-config.ts).
export const UPSTREAM_NAME = "Jarela";
export const UPSTREAM_URL = "https://github.com/CircuitWall/jarela";

// The "Powered by" credit only renders in a rebranded build.
export function isRebranded() {
  return BRAND.name !== UPSTREAM_NAME;
}

export function brandText(template) {
  return String(template)
    .replaceAll("{name}", BRAND.name)
    .replaceAll("{shortName}", BRAND.shortName);
}

// MV3 forbids inline <script>, so markup ships `data-brand-template` /
// `data-brand-title-template` placeholders that this fills in. `root` may be
// a Document, Element or ShadowRoot.
export function applyBrand(root = document) {
  for (const el of root.querySelectorAll("[data-brand-template]")) {
    el.textContent = brandText(el.getAttribute("data-brand-template"));
  }
  for (const el of root.querySelectorAll("[data-brand-title-template]")) {
    el.setAttribute("title", brandText(el.getAttribute("data-brand-title-template")));
  }
  // Only a Document exposes documentElement.
  root.documentElement?.style.setProperty("--brand-accent", BRAND.accentColor);
}

export function mountUpstreamCredit(container, doc = document) {
  if (!container || !isRebranded()) return;
  const a = doc.createElement("a");
  a.href = UPSTREAM_URL;
  a.target = "_blank";
  a.rel = "noreferrer noopener";
  a.className = "powered-by";
  a.textContent = `Powered by ${UPSTREAM_NAME}`;
  container.appendChild(a);
}
