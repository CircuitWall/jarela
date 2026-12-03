import { NextRequest } from "next/server";
import { errorResponse } from "@/lib/api/responses";
import { refreshPricingSnapshot } from "@/lib/pricing/snapshot";

export async function POST(req: NextRequest) {
  try {
    const query = req.nextUrl.searchParams;
    const ttlRaw = query.get("ttlDays");
    const { refreshed, reason, snapshot } = await refreshPricingSnapshot({ force: query.get("force") === "1", ttlDays: ttlRaw ? Number(ttlRaw) : undefined });
    return Response.json({ refreshed, reason, generated_at: snapshot.generated_at, ttl_days: snapshot.ttl_days, source_count: snapshot.sources.length });
  } catch (err) {
    console.error("[dashboard-pricing] refresh failed:", err);
    return errorResponse("Failed to refresh pricing snapshot", 500);
  }
}
