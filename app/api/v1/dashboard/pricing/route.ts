import { NextRequest } from "next/server";
import { routeFailureResponse } from "@/lib/api/route-diagnostics";
import { refreshPricingSnapshot } from "@/lib/pricing/snapshot";

export async function POST(req: NextRequest) {
  try {
    const query = req.nextUrl.searchParams;
    const ttlRaw = query.get("ttlDays");
    const { refreshed, reason, snapshot } = await refreshPricingSnapshot({ force: query.get("force") === "1", ttlDays: ttlRaw ? Number(ttlRaw) : undefined });
    return Response.json({ refreshed, reason, generated_at: snapshot.generated_at, ttl_days: snapshot.ttl_days, source_count: snapshot.sources.length });
  } catch (err) {
    return routeFailureResponse(req, err, {
      message: "Failed to refresh pricing snapshot",
      status: 500,
      context: {
        force: req.nextUrl.searchParams.get("force") === "1",
        ttl_days: req.nextUrl.searchParams.get("ttlDays") ?? undefined,
      },
    });
  }
}
