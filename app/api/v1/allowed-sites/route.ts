import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { addAllowedSite, listAllowedSites } from "@/lib/stores/allowed-sites";
import { validateBody } from "@/lib/api/responses";

// Hosts the agent may use as the user (navigation + cookie passthrough); GET omits cookie values.

const AddInputSchema = z.object({ hostname: z.string().min(1).max(253), ssrf_bypass: z.boolean().optional() });

export function GET() {
  return NextResponse.json({ sites: listAllowedSites() });
}

export async function POST(req: NextRequest) {
  const parsed = await validateBody(req, AddInputSchema);
  if (parsed instanceof NextResponse) return parsed;
  const result = addAllowedSite(parsed);
  if ("error" in result) return NextResponse.json(result, { status: 400 });
  return NextResponse.json({ site: result }, { status: 201 });
}
