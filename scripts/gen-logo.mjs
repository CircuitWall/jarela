// Generates Jarela logo asset variants from public/logo-source.png:
//   logo-mark.png (320w README hero), logo-mark-transparent[-dark].png (512w in-app marks),
//   logo.svg (raster-embedding SVG wrapper),
//   icon-{192,512}[-maskable][-light].png and apple-touch-icon[-light].png (PWA / iOS),
//   favicon.svg (theme-aware), favicon-{32,16}.png, favicon.ico (32 + 16).
// The dark set is the default: a glowing J on navy reads against any wallpaper.
//
// Run: node scripts/gen-logo.mjs

import sharp from "sharp";
import { writeFileSync } from "node:fs";

const PUBLIC = new URL("../public/", import.meta.url);
const SRC = new URL("logo-source.png", PUBLIC).pathname.replace(/^\//, "");
const out = (name) => new URL(name, PUBLIC).pathname.replace(/^\//, "");
const PNG = { compressionLevel: 9 };

const LETTER_FILL = { r: 224, g: 242, b: 254 }; // sky-100 #e0f2fe
const LIGHT_LETTER = { r: 15, g: 23, b: 56 }; // deep navy #0f1738

const PALETTE_DARK = {
  bg: { r: 10, g: 14, b: 26, alpha: 1 }, // #0a0e1a
  bgInner: { r: 26, g: 34, b: 64, alpha: 1 }, // #1a2240
  glow: { r: 125, g: 211, b: 252 }, // sky-300 #7dd3fc
  letter: LETTER_FILL,
  glowBlend: "screen",
};
const PALETTE_LIGHT = {
  bg: { r: 248, g: 250, b: 252, alpha: 1 }, // slate-50 #f8fafc
  bgInner: { r: 224, g: 232, b: 244, alpha: 1 }, // soft cool #e0e8f4
  glow: { r: 56, g: 132, b: 224 }, // sky-500-ish #3884e0
  letter: LIGHT_LETTER,
  // `multiply` darkens toward blue on a light background instead of washing out.
  glowBlend: "multiply",
};

const hex = (c) => "#" + [c.r, c.g, c.b].map((v) => v.toString(16).padStart(2, "0")).join("");
const fit = async (input, size) => sharp(input).resize({ width: size, height: size, fit: "inside" }).png().toBuffer();

// Recolor the J silhouette: keep alpha as the mask, replace RGB with a flat tint.
async function tintedMark(tint) {
  const { data, info } = await sharp(await transparentMarkPng()).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  for (let i = 0; i < data.length; i += 4) {
    if (data[i + 3] === 0) continue;
    data[i] = tint.r;
    data[i + 1] = tint.g;
    data[i + 2] = tint.b;
  }
  return sharp(data, { raw: { width: info.width, height: info.height, channels: 4 } }).png(PNG).toBuffer();
}

// Radial-gradient background + two-stop blurred halo + tinted J. `masked` skips
// the rounded-square clip so Android's shape mask can crop without cutting the J.
async function glowIcon({ size, masked = false, palette }) {
  const { bg, bgInner, glow, letter, glowBlend = "screen" } = palette;
  const inner = Math.round(size * (masked ? 0.6 : 0.68));
  const fitted = await fit(await tintedMark(letter), inner);
  const glowFitted = await fit(await tintedMark(glow), inner);
  const glowNear = await sharp(glowFitted).blur(Math.max(2, size / 64)).png().toBuffer();
  const glowFar = await sharp(glowFitted).blur(Math.max(6, size / 24)).png().toBuffer();

  const mid = (key) => Math.round((bg[key] + bgInner[key]) / 2);
  const midColor = hex({ r: mid("r"), g: mid("g"), b: mid("b") });
  const bgSvg = Buffer.from(
    `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 ${size} ${size}">
      <defs>
        <radialGradient id="g" cx="50%" cy="42%" r="75%">
          <stop offset="0%"  stop-color="${hex(bgInner)}"/>
          <stop offset="55%" stop-color="${midColor}"/>
          <stop offset="100%" stop-color="${hex(bg)}"/>
        </radialGradient>
      </defs>
      <rect width="${size}" height="${size}" fill="url(#g)"/>
    </svg>`,
  );
  let canvas = await sharp(bgSvg).png().toBuffer();

  if (!masked) {
    const radius = Math.round(size * 0.22);
    const maskSvg = Buffer.from(
      `<svg width="${size}" height="${size}"><rect width="${size}" height="${size}" rx="${radius}" ry="${radius}" fill="#fff"/></svg>`,
    );
    canvas = await sharp(canvas).composite([{ input: maskSvg, blend: "dest-in" }]).png().toBuffer();
  }

  return sharp(canvas)
    .composite([
      { input: glowFar, gravity: "center", blend: glowBlend },
      { input: glowNear, gravity: "center", blend: glowBlend },
      { input: fitted, gravity: "center" },
    ])
    .png(PNG);
}

// Trim the source and key out the near-white background: the inverted grayscale
// becomes the alpha channel (white = 0, dark blue ≈ 255).
let _markCache = null;
async function transparentMarkPng() {
  if (_markCache) return _markCache;
  const trimmed = sharp(SRC).trim({ threshold: 10 });
  const { data: rgbData, info } = await trimmed.clone().removeAlpha().raw().toBuffer({ resolveWithObject: true });
  const alphaRaw = await trimmed.clone().grayscale().negate().raw().toBuffer();

  // Boost alpha slightly so anti-aliased edges stay visible.
  const alpha = Buffer.alloc(alphaRaw.length);
  for (let i = 0; i < alphaRaw.length; i++) {
    const v = alphaRaw[i];
    alpha[i] = v < 12 ? 0 : Math.min(255, Math.round(v * 1.15));
  }

  const raw = (channels) => ({ raw: { width: info.width, height: info.height, channels } });
  _markCache = await sharp(rgbData, raw(3)).joinChannel(alpha, raw(1)).png(PNG).toBuffer();
  return _markCache;
}

// Fit the transparent mark into a transparent square canvas.
async function squareIcon({ size, padding = 0.12 }) {
  const resized = await fit(await transparentMarkPng(), Math.round(size * (1 - padding * 2)));
  return sharp({ create: { width: size, height: size, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } } })
    .composite([{ input: resized, gravity: "center" }])
    .png(PNG);
}

async function embeddedPngSvg(markPng, width) {
  const png = await sharp(markPng).resize({ width }).png(PNG).toBuffer();
  const meta = await sharp(png).metadata();
  return { meta, b64: png.toString("base64") };
}

async function main() {
  await sharp(SRC).trim({ threshold: 10 }).resize({ width: 320 }).png(PNG).toFile(out("logo-mark.png"));

  // Navy J for light UI surfaces, sky J for dark ones (the <Logo /> component swaps on theme).
  const markPng = await transparentMarkPng();
  await sharp(markPng).resize({ width: 512 }).png(PNG).toFile(out("logo-mark-transparent.png"));
  await sharp(await tintedMark(LETTER_FILL)).resize({ width: 512 }).png(PNG).toFile(out("logo-mark-transparent-dark.png"));

  for (const masked of [false, true]) {
    for (const [palette, suffix] of [[PALETTE_DARK, ""], [PALETTE_LIGHT, "-light"]]) {
      for (const size of [192, 512]) {
        await (await glowIcon({ size, masked, palette })).toFile(out(`icon-${size}${masked ? "-maskable" : ""}${suffix}.png`));
      }
    }
  }

  // iOS ignores prefers-color-scheme for apple-touch-icon, so dark stays the default.
  await (await glowIcon({ size: 180, palette: PALETTE_DARK })).toFile(out("apple-touch-icon.png"));
  await (await glowIcon({ size: 180, palette: PALETTE_LIGHT })).toFile(out("apple-touch-icon-light.png"));

  // Transparent PNG favicons sit on any browser-chrome color.
  await (await squareIcon({ size: 32 })).toFile(out("favicon-32.png"));
  await (await squareIcon({ size: 16 })).toFile(out("favicon-16.png"));

  // Theme-aware SVG favicon: CSS filters keyed to prefers-color-scheme re-tint one embedded raster.
  const fav = await embeddedPngSvg(markPng, 128);
  const favSvg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${fav.meta.width} ${fav.meta.height}" width="${fav.meta.width}" height="${fav.meta.height}">
  <style>
    /* Default = dark UI: light sky tint. */
    image { filter: brightness(0) saturate(100%) invert(95%) sepia(8%) saturate(380%) hue-rotate(180deg); }
    /* Light UI: keep the deep navy mark. */
    @media (prefers-color-scheme: light) {
      image { filter: none; }
    }
  </style>
  <title>Jarela (${hex(LIGHT_LETTER)} / ${hex(LETTER_FILL)})</title>
  <image href="data:image/png;base64,${fav.b64}" width="${fav.meta.width}" height="${fav.meta.height}"/>
</svg>
`;
  writeFileSync(out("favicon.svg"), favSvg);

  const png32 = await (await squareIcon({ size: 32 })).toBuffer();
  const png16 = await (await squareIcon({ size: 16 })).toBuffer();
  writeFileSync(out("favicon.ico"), buildIco([png16, png32]));

  // Raster-embedding SVG wrapper: crisp at typical UI sizes (≤96px) and only a few KB.
  const { meta, b64 } = await embeddedPngSvg(markPng, 256);
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${meta.width} ${meta.height}" width="${meta.width}" height="${meta.height}"><image href="data:image/png;base64,${b64}" width="${meta.width}" height="${meta.height}"/></svg>\n`;
  writeFileSync(out("logo.svg"), svg);

  console.log("ok");
}

// Minimal ICO container with PNG payloads: ICONDIR (6) + ICONDIRENTRY * n (16 each) + payloads.
function buildIco(pngs) {
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0); // reserved
  header.writeUInt16LE(1, 2); // type 1 = icon
  header.writeUInt16LE(pngs.length, 4);

  const entries = Buffer.alloc(16 * pngs.length);
  let offset = 6 + 16 * pngs.length;
  pngs.forEach((buf, i) => {
    // Width/height come from the PNG IHDR chunk (bytes 16..23, big-endian).
    const [w, h] = [buf.readUInt32BE(16), buf.readUInt32BE(20)];
    const off = i * 16;
    entries.writeUInt8(w >= 256 ? 0 : w, off + 0);
    entries.writeUInt8(h >= 256 ? 0 : h, off + 1);
    entries.writeUInt8(0, off + 2); // color palette
    entries.writeUInt8(0, off + 3); // reserved
    entries.writeUInt16LE(1, off + 4); // color planes
    entries.writeUInt16LE(32, off + 6); // bpp
    entries.writeUInt32LE(buf.length, off + 8);
    entries.writeUInt32LE(offset, off + 12);
    offset += buf.length;
  });

  return Buffer.concat([header, entries, ...pngs]);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
