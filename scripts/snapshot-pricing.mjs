#!/usr/bin/env node
// Snapshot official provider pricing pages into docs/journal/pricing-snapshot.json:
// fetch metadata (status, etag, last-modified, content hash) plus best-effort
// price-like lines for review. No unified pricing API exists; this is a
// monitoring aid, not an accounting source of truth.

import { createHash } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";

const HTML_PAGE = "Official pricing page (HTML)";
const SOURCES = [
  ["openai", "OpenAI", "https://openai.com/api/pricing/", HTML_PAGE],
  ["anthropic", "Anthropic", "https://www.anthropic.com/pricing", HTML_PAGE],
  ["google-gemini", "Google Gemini", "https://ai.google.dev/gemini-api/docs/pricing", "Official pricing docs page (HTML)"],
  ["deepseek", "DeepSeek", "https://platform.deepseek.com/pricing", HTML_PAGE],
  ["cohere", "Cohere", "https://cohere.com/pricing", HTML_PAGE],
  ["moonshot", "Moonshot AI (Kimi)", "https://platform.kimi.com/docs/price/chat", "Official Kimi API pricing (may render in Chinese)"],
  [
    "qwen", "Qwen (Alibaba / Dashscope)", "https://www.alibabacloud.com/help/en/model-studio/pricing",
    "Alibaba Cloud Model Studio international pricing",
  ],
].map(([id, name, pricing_url, notes]) => ({ id, name, pricing_url, notes }));

const PRICE_LINE_RE = new RegExp(
  [
    String.raw`\$\s*\d+(?:\.\d+)?\s*(?:/|per)\s*(?:1\s*[MK]|million|thousand)?\s*(?:input|output)?\s*(?:tokens?|chars?)`,
    String.raw`(?:input|output)\s*\$\s*\d+(?:\.\d+)?\s*(?:/|per)\s*(?:1\s*[MK]|million|thousand)?\s*(?:tokens?|chars?)`,
    String.raw`\$\s*\d+(?:\.\d+)?\s*(?:/|per)\s*(?:image|minute|request)`,
  ].join("|"),
  "gi",
);

function hashContent(text) {
  return createHash("sha256").update(text).digest("hex");
}

function extractPriceSignals(html) {
  const plain = html
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/\s+/g, " ")
    .trim();

  const hits = plain.match(PRICE_LINE_RE) ?? [];
  return [...new Set(hits.map((s) => s.trim()))].slice(0, 40);
}

async function fetchSource({ id, name, pricing_url, notes }) {
  const row = { id, name, pricing_url, notes, fetched_at: new Date().toISOString() };
  try {
    const res = await fetch(pricing_url, {
      headers: {
        "user-agent": "jarela-pricing-snapshot/1.0 (+local-script)",
        accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
      },
    });

    const body = await res.text();
    return {
      ...row,
      ok: res.ok,
      status: res.status,
      etag: res.headers.get("etag"),
      last_modified: res.headers.get("last-modified"),
      content_hash: hashContent(body),
      content_length: body.length,
      price_signals: extractPriceSignals(body),
      error: null,
    };
  } catch (error) {
    return {
      ...row,
      ok: false,
      status: null,
      etag: null,
      last_modified: null,
      content_hash: null,
      content_length: 0,
      price_signals: [],
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

async function main() {
  const results = [];
  for (const source of SOURCES) {
    // Sequential by design: gentler on provider sites and easier to debug.
    const row = await fetchSource(source);
    results.push(row);
    const state = row.ok ? `ok:${row.status}` : `fail:${row.status ?? "network"}`;
    console.log(`[pricing] ${source.id} -> ${state} signals=${row.price_signals.length}`);
  }

  const snapshot = {
    generated_at: new Date().toISOString(),
    disclaimer:
      "No unified stable pricing API exists across providers. Verify final pricing manually on each official page.",
    sources: results,
  };

  const outPath = resolve("docs", "journal", "pricing-snapshot.json");
  await mkdir(dirname(outPath), { recursive: true });
  await writeFile(outPath, JSON.stringify(snapshot, null, 2) + "\n", "utf8");
  console.log(`[pricing] wrote ${outPath}`);
}

main().catch((err) => {
  console.error("[pricing] fatal:", err);
  process.exitCode = 1;
});
