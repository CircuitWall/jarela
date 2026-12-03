// ADR-0010. One minimal vendor request per key, bypassing providers (no model_configs yet).

import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { errorJson } from "@/lib/api/responses";

const Body = z.object({
  provider: z.enum(["anthropic", "openai", "gemini", "deepseek"]),
  api_key: z.string().min(1),
});

type ModelList = { data?: Array<{ id: string }>; models?: Array<{ name: string }> };

interface KeyCheck {
  vendor: string;
  precheck?: (key: string) => string | null;
  request: (key: string) => { url: string; headers?: Record<string, string> };
  refused: (status: number) => string | null;
  models: (data: ModelList) => string[];
}

const ids = (data: ModelList) => (data.data ?? []).map((m) => m.id);

const KEY_CHECKS: Record<z.infer<typeof Body>["provider"], KeyCheck> = {
  anthropic: {
    vendor: "Anthropic",
    precheck: (key) => (key.startsWith("sk-") ? null : "this doesn't look like an Anthropic key (expected sk-ant-…)"),
    request: (key) => ({ url: "https://api.anthropic.com/v1/models", headers: { "x-api-key": key, "anthropic-version": "2023-06-01" } }),
    refused: (status) => status === 401 || status === 403
      ? "Anthropic rejected the key (401/403). Regenerate at console.anthropic.com."
      : status === 429 ? "Anthropic rate-limited the request. Wait and retry." : null,
    models: (data) => ids(data).sort(),
  },
  openai: {
    vendor: "OpenAI",
    precheck: (key) => (key.startsWith("sk-ant-") ? "this looks like an Anthropic key, not an OpenAI key" : null),
    request: (key) => ({ url: "https://api.openai.com/v1/models", headers: { Authorization: `Bearer ${key}` } }),
    refused: (status) => status === 401
      ? "OpenAI rejected the key (401). Verify it at platform.openai.com/api-keys."
      : status === 429 ? "OpenAI rate-limited the request. Wait and retry." : null,
    models: (data) => ids(data).filter((id) => /^(gpt-|o\d|chatgpt-)/.test(id)).sort(),
  },
  gemini: {
    vendor: "Google",
    precheck: (key) => (key.startsWith("AIza") ? null : "this doesn't look like a Google AI Studio key (expected AIza…)"),
    request: (key) => ({ url: `https://generativelanguage.googleapis.com/v1beta/models?key=${encodeURIComponent(key)}` }),
    refused: (status) => status === 400 || status === 401 || status === 403
      ? `Google rejected the key (${status}). Verify at aistudio.google.com/apikey.`
      : null,
    models: (data) => (data.models ?? []).map((m) => m.name.replace(/^models\//, "")).filter((id) => id.startsWith("gemini-")).sort(),
  },
  deepseek: {
    vendor: "DeepSeek",
    request: (key) => ({ url: "https://api.deepseek.com/v1/models", headers: { Authorization: `Bearer ${key}` } }),
    refused: (status) => (status === 401 ? "DeepSeek rejected the key (401)." : null),
    models: (data) => ids(data).sort(),
  },
};

async function testKey(check: KeyCheck, key: string) {
  const mismatch = check.precheck?.(key);
  if (mismatch) return { ok: false, error: mismatch };
  const { url, headers } = check.request(key);
  const res = await fetch(url, { headers, signal: AbortSignal.timeout(15_000) });
  const refused = check.refused(res.status);
  if (refused) return { ok: false, error: refused };
  if (!res.ok) return { ok: false, error: `${check.vendor} returned ${res.status}` };
  return { ok: true, models: check.models((await res.json()) as ModelList) };
}

export async function POST(req: NextRequest) {
  let parsed: z.infer<typeof Body>;
  try {
    parsed = Body.parse(await req.json());
  } catch (err) {
    return errorJson({ ok: false, error: "invalid request", hint: String(err) }, { status: 400 });
  }

  try {
    return NextResponse.json(await testKey(KEY_CHECKS[parsed.provider], parsed.api_key));
  } catch (err) {
    return NextResponse.json(
      { ok: false, error: "network error", hint: String(err instanceof Error ? err.message : err) },
      { status: 200 },
    );
  }
}
