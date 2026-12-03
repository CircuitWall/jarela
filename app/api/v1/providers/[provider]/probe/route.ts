/** @public — `POST /api/v1/providers/[provider]/probe`: 1-token ping of a provider/model/params combination. */

import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { getProvider } from "@/lib/providers";
import { getModelConfig, getModelParams } from "@/lib/stores/model-config";
import { getCredential, getCredentialParams } from "@/lib/stores/credentials";
import { validateBody } from "@/lib/api/responses";
import type { ProviderParams } from "@/lib/providers/types";
import { errorMessage } from "@/lib/utils/error";

type Params = { params: Promise<{ provider: string }> };

const PROBE_TIMEOUT_MS = 15_000;

const ProbeBody = z.object({
  model_id: z.string().min(1, "model_id required"),
  params: z.record(z.string(), z.unknown()).optional(),
  name: z.string().optional(),
  credential_id: z.string().optional(),
});

export async function POST(req: NextRequest, { params }: Params) {
  const { provider: providerName } = await params;
  const body = await validateBody(req, ProbeBody);
  if (body instanceof NextResponse) return body;

  // Low→high: saved credential, saved config, form params (stored secrets never reach the client).
  const cred = body.credential_id ? getCredential(body.credential_id) : undefined;
  const cfg = body.name ? getModelConfig(body.name) : undefined;
  const providerParams: ProviderParams = {
    ...(cred ? getCredentialParams(cred) : {}),
    ...(cfg ? getModelParams(cfg) : {}),
    ...(body.params ?? {}),
  };

  let provider;
  try {
    provider = getProvider(providerName);
  } catch (e) {
    return NextResponse.json({ ok: false, error: String(e instanceof Error ? e.message : e) }, { status: 200 });
  }

  const probe = async () => {
    const { stream } = await provider.chat(body.model_id, [{ role: "user", content: "ping" }], { ...providerParams, max_tokens: 1 });
    const iter = stream[Symbol.asyncIterator]();
    await iter.next();
    try { await (iter as { return?: () => Promise<unknown> }).return?.(); } catch { /* best-effort */ }
  };

  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    await Promise.race([
      probe(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`probe timed out after ${PROBE_TIMEOUT_MS}ms`)), PROBE_TIMEOUT_MS);
      }),
    ]);
    return NextResponse.json({ ok: true });
  } catch (e) {
    const msg = errorMessage(e);
    return NextResponse.json({ ok: false, error: msg });
  } finally {
    // Otherwise the timer later fires an unhandled rejection.
    if (timer) clearTimeout(timer);
  }
}
