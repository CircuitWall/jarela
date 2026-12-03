// Element picker overlay + send animation, injected by background.js. Re-
// injection is a no-op. Hovered elements get an outline, a click flashes the
// element and flies a "Sent" pill toward the toolbar icon, ESC cancels.
// Pure helpers come from lib/helpers.mjs so vitest exercises the same code.

(async () => {
  if (window.__jarelaPickerActive) return;
  window.__jarelaPickerActive = true;

  const helpers = await import(chrome.runtime.getURL("lib/helpers.mjs"));
  const { BRAND, applyBrand } = await import(chrome.runtime.getURL("lib/brand.mjs"));
  applyBrand(); // stamps --brand-accent for the injected content.css


  const overlay = document.createElement("div");
  overlay.id = "__jarela-overlay";

  const banner = document.createElement("div");
  banner.id = "__jarela-banner";
  banner.textContent = `${BRAND.name} picker — click an element to capture it. ESC to cancel.`;

  document.documentElement.appendChild(overlay);
  document.documentElement.appendChild(banner);

  let currentTarget = null;

  function moveOverlay(rect) {
    overlay.style.top = `${rect.top + window.scrollY}px`;
    overlay.style.left = `${rect.left + window.scrollX}px`;
    overlay.style.width = `${rect.width}px`;
    overlay.style.height = `${rect.height}px`;
  }

  function onMouseMove(ev) {
    const t = ev.target;
    if (!t || t === overlay || t === banner || t.closest?.("#__jarela-overlay,#__jarela-banner,.jarela-send-pill")) {
      return;
    }
    currentTarget = t;
    moveOverlay(t.getBoundingClientRect());
  }

  function teardown() {
    document.removeEventListener("mousemove", onMouseMove, true);
    document.removeEventListener("click", onClick, true);
    document.removeEventListener("keydown", onKey, true);
    overlay.remove();
    banner.remove();
    window.__jarelaPickerActive = false;
  }

  async function onClick(ev) {
    if (!currentTarget) return;
    ev.preventDefault();
    ev.stopPropagation();
    ev.stopImmediatePropagation();

    const target = currentTarget;
    const rect = target.getBoundingClientRect();
    document.removeEventListener("mousemove", onMouseMove, true);
    document.removeEventListener("click", onClick, true);

    // Feedback before the network round-trip so it feels snappy.
    target.classList.add("jarela-flash-pulse");
    spawnSendPill(rect);
    banner.textContent = `Sending to ${BRAND.name}…`;
    banner.classList.add("jarela-sending");

    // Best-effort element screenshot; any failure falls back to text-only.
    let screenshot = null;
    try {
      screenshot = await captureElementScreenshot(target, rect);
    } catch (err) {
      console.warn("[jarela] element screenshot failed:", err);
    }

    const payload = helpers.composePayload({
      url: location.href,
      title: document.title,
      selector: helpers.buildCssSelector(target),
      tagName: target.tagName,
      text: (target.innerText || target.textContent || "").trim(),
      capturedAt: new Date().toISOString(),
      screenshot: screenshot?.data ?? undefined,
      screenshotMediaType: screenshot?.mediaType ?? undefined,
    });

    let res;
    try {
      res = await chrome.runtime.sendMessage({ type: "jarela-capture", payload });
    } catch (err) {
      res = { ok: false, body: { error: String(err) } };
    }

    target.classList.remove("jarela-flash-pulse");
    banner.classList.remove("jarela-sending");

    if (res?.ok) {
      const b = res.body ?? {};
      const where = b.agent_name
        ? (b.created_thread
            ? ` to ${b.agent_name} (new thread)`
            : ` to ${b.agent_name}${b.thread_title ? ` — “${b.thread_title}”` : ""}`)
        : "";
      const tail = b.truncated
        ? ` · truncated to 100KB (original ${b.originalBytes.toLocaleString()} bytes)`
        : "";
      banner.textContent = `✓ Sent${where}${tail}. Open ${BRAND.name} to ask a question.`;
      banner.classList.add("jarela-success");
    } else {
      const errMsg = res?.body?.error ?? `HTTP ${res?.status ?? "?"}`;
      banner.textContent = `✗ Couldn't send: ${errMsg}`;
      banner.classList.add("jarela-error");
    }

    setTimeout(teardown, 2500);
  }

  function onKey(ev) {
    if (ev.key === "Escape") {
      ev.preventDefault();
      teardown();
    }
  }

  function spawnSendPill(fromRect) {
    const pill = document.createElement("div");
    pill.className = "jarela-send-pill";
    pill.textContent = "✈ Sent";
    pill.style.top = `${fromRect.top + window.scrollY}px`;
    pill.style.left = `${fromRect.left + window.scrollX}px`;
    document.documentElement.appendChild(pill);
    // Fly toward the toolbar icon via custom properties the keyframes read.
    requestAnimationFrame(() => {
      pill.style.setProperty("--dx", `${window.innerWidth - fromRect.left - 60}px`);
      pill.style.setProperty("--dy", `${-fromRect.top - 40}px`);
      pill.classList.add("jarela-send-pill-fly");
    });
    setTimeout(() => pill.remove(), 900);
  }

  // PNG of just the picked element: the SW captures the visible viewport
  // (content scripts can't), then we crop to the element ∩ viewport at
  // devicePixelRatio. Null when nothing is on screen or the capture failed.
  async function captureElementScreenshot(_target, rect) {
    // Hide the picker chrome so it doesn't bleed into the screenshot.
    const hidden = [overlay, banner, ...document.querySelectorAll(".jarela-send-pill")]
      .map((node) => [node, node.style.display]);
    for (const [node] of hidden) node.style.display = "none";
    let res;
    try {
      // One frame lets the layer recompose without the picker chrome.
      await new Promise((r) => requestAnimationFrame(() => r(null)));
      res = await chrome.runtime.sendMessage({ type: "jarela-capture-visible-tab" });
    } finally {
      for (const [node, display] of hidden) node.style.display = display;
    }
    if (!res?.ok || typeof res.body?.dataUrl !== "string") return null;

    const left = Math.max(0, rect.left);
    const top = Math.max(0, rect.top);
    const cssW = Math.min(window.innerWidth, rect.right) - left;
    const cssH = Math.min(window.innerHeight, rect.bottom) - top;
    if (cssW <= 1 || cssH <= 1) return null;

    const dpr = window.devicePixelRatio || 1;
    const sx = Math.round(left * dpr);
    const sy = Math.round(top * dpr);
    const bitmap = await createImageBitmap(await (await fetch(res.body.dataUrl)).blob());
    try {
      // Clamp to the bitmap: some platforms report dpr=2 but capture at 1x.
      const w = Math.min(Math.round(cssW * dpr), Math.max(1, bitmap.width - sx));
      const h = Math.min(Math.round(cssH * dpr), Math.max(1, bitmap.height - sy));
      const data = await helpers.cropBitmapToBase64(bitmap, sx, sy, w, h, "image/png");
      return data === null ? null : { data, mediaType: "image/png" };
    } finally {
      bitmap.close?.();
    }
  }

  document.addEventListener("mousemove", onMouseMove, true);
  document.addEventListener("click", onClick, true);
  document.addEventListener("keydown", onKey, true);
})();
