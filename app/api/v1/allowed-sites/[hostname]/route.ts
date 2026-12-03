import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { putCookies, removeAllowedSite, setSsrfBypass, type CookieRecord } from "@/lib/stores/allowed-sites";
import { validateBody, errorResponse } from "@/lib/api/responses";
import { NOT_FOUND_ERRORS } from "@/lib/api/errors";

// PUT: extension cookie push (403 when the host isn't listed — its cache may be stale). PATCH: SSRF bypass.

const CookieSchema = z.object({
  name: z.string(),
  value: z.string(),
  domain: z.string(),
  path: z.string(),
  secure: z.boolean().optional(),
  httpOnly: z.boolean().optional(),
  expirationDate: z.number().optional(),
});

const PutInputSchema = z.object({ cookies: z.array(CookieSchema).max(500) });

const PatchInputSchema = z.object({ ssrf_bypass: z.boolean() });

interface RouteContext { params: Promise<{ hostname: string }> }

export async function PUT(req: NextRequest, ctx: RouteContext) {
  const { hostname } = await ctx.params;
  const parsed = await validateBody(req, PutInputSchema);
  if (parsed instanceof NextResponse) return parsed;
  if (!putCookies(hostname, parsed.cookies as CookieRecord[])) {
    return errorResponse("host is not on the allowed-sites list", 403);
  }
  return NextResponse.json({ ok: true, count: parsed.cookies.length });
}

export async function PATCH(req: NextRequest, ctx: RouteContext) {
  const { hostname } = await ctx.params;
  const parsed = await validateBody(req, PatchInputSchema);
  if (parsed instanceof NextResponse) return parsed;
  if (!setSsrfBypass(hostname, parsed.ssrf_bypass)) return errorResponse(NOT_FOUND_ERRORS.HOST, 404);
  return NextResponse.json({ ok: true });
}

export async function DELETE(_req: NextRequest, ctx: RouteContext) {
  const { hostname } = await ctx.params;
  return NextResponse.json({ deleted: removeAllowedSite(hostname) });
}
