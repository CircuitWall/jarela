/**
 * @public — `PUT` / `DELETE /api/v1/credentials/[id]`. PUT merges `params`, and `"***"` secrets keep
 * the stored value; DELETE refuses while a model_config references the credential.
 */

import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { deleteCredential, getCredential, getCredentialParams, isCredentialReferenced, SECRET_PARAM_KEYS, updateCredential } from "@/lib/stores/credentials";
import { errorResponse, errorJson } from "@/lib/api/responses";
import { parseJsonSafe } from "@/lib/utils/json";
import { probeCredentialAfterSave } from "@/lib/health/credential-probe";
import { withKeyedMutation } from "@/lib/utils/keyed-mutation";
import { NOT_FOUND_ERRORS } from "@/lib/api/errors";

type Params = { params: Promise<{ id: string }> };

const UpdateBody = z.object({
  provider: z.string().min(1).optional(),
  auth_method: z.enum(["api_key", "oauth"]).optional(),
  label: z.string().nullable().optional(),
  is_default: z.boolean().optional(),
  params: z.record(z.string(), z.unknown()).optional(),
});

function publicView(row: ReturnType<typeof getCredential>) {
  if (!row) return null;
  const params = parseJsonSafe<Record<string, unknown>>(row.params, {});
  const safe = Object.fromEntries(Object.entries(params).map(([k, v]) =>
    [k, SECRET_PARAM_KEYS.has(k) && typeof v === "string" && v.length > 0 ? "***" : v]));
  return { ...row, params: safe, is_default: row.is_default === 1 };
}

export async function PUT(req: NextRequest, { params }: Params) {
  const { id } = await params;
  const parsed = UpdateBody.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return errorResponse(parsed.error.message);
  return withKeyedMutation(`credential:${id}`, () => updateCredentialRequest(req, id, parsed.data));
}

async function updateCredentialRequest(req: NextRequest, id: string, patch: z.infer<typeof UpdateBody>) {
  const existing = getCredential(id);
  if (!existing) return errorResponse(NOT_FOUND_ERRORS.DEFAULT, 404);
  // "***" keeps the stored secret so a redacted round-trip is safe.
  const stored = getCredentialParams(existing);
  const merged: Record<string, unknown> = { ...stored };
  if (patch.params) {
    for (const [k, v] of Object.entries(patch.params)) {
      if (SECRET_PARAM_KEYS.has(k) && v === "***") continue;
      merged[k] = v;
    }
  }
  const next = updateCredential(id, {
    provider: patch.provider,
    auth_method: patch.auth_method,
    label: patch.label,
    is_default: patch.is_default,
    params: merged,
  });
  // Refuse-save-on-401 (ADR-0070): roll back on `auth_failed` unless `?force=1`.
  const force = req.nextUrl.searchParams.get("force") === "1";
  if (!force && next) {
    const provider = patch.provider ?? existing.provider;
    const probe = await probeCredentialAfterSave({ credentialId: id, provider }).catch(() => null);
    if (probe && probe.status === "auth_failed") {
      updateCredential(id, {
        provider: existing.provider,
        auth_method: existing.auth_method,
        label: existing.label,
        is_default: existing.is_default === 1,
        params: stored,
      });
      return errorJson({ error: probe.error ?? "credential rejected by provider", code: "auth_failed" }, { status: 400 });
    }
  }
  return NextResponse.json(publicView(next));
}

export async function DELETE(_req: NextRequest, { params }: Params) {
  const { id } = await params;
  return withKeyedMutation(`credential:${id}`, () => {
    if (isCredentialReferenced(id)) {
      return errorJson({ error: "Credential is in use; rebind dependent models first.", code: "in_use" }, { status: 409 });
    }
    const deleted = deleteCredential(id);
    if (!deleted) return errorResponse(NOT_FOUND_ERRORS.DEFAULT, 404);
    return NextResponse.json({ deleted: true });
  });
}
