import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { getUserProfile, setLocationConsent, updateUserLocation } from "@/lib/stores/user-profile";
import { errorMessage } from "@/lib/utils/error";
import { errorJson, errorResponse } from "@/lib/api/responses";

// POST upserts the browser's latest coordinates; rejected without location consent.
const PostBody = z.object({
  lat: z.number().finite().gte(-90).lte(90),
  lng: z.number().finite().gte(-180).lte(180),
  accuracy_m: z.number().finite().nonnegative().optional().nullable(),
  label: z.string().max(200).optional().nullable(),
});

const PutBody = z.object({ consent: z.boolean() });

async function parseBody<S extends z.ZodTypeAny>(req: NextRequest, schema: S): Promise<z.infer<S> | NextResponse> {
  try {
    return schema.parse(await req.json());
  } catch (e) {
    return errorJson({ error: "invalid body", detail: errorMessage(e) }, { status: 400 });
  }
}

export async function POST(req: NextRequest) {
  const parsed = await parseBody(req, PostBody);
  if (parsed instanceof NextResponse) return parsed;
  try {
    return NextResponse.json(updateUserLocation(parsed));
  } catch (e) {
    return errorResponse(errorMessage(e), 409);
  }
}

export async function PUT(req: NextRequest) {
  const parsed = await parseBody(req, PutBody);
  if (parsed instanceof NextResponse) return parsed;
  return NextResponse.json(setLocationConsent(parsed.consent));
}

// DELETE revokes consent and wipes stored coordinates.
export function DELETE() {
  return NextResponse.json(setLocationConsent(false));
}

export function GET() {
  return NextResponse.json(getUserProfile());
}
