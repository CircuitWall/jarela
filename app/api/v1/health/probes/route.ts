import { NextRequest, NextResponse } from "next/server";
import { getHealthSnapshot, runAllHealthProbes } from "@/lib/health/runner";

export async function GET(req: NextRequest) {
  const refresh = new URL(req.url).searchParams.get("refresh") === "1";
  return NextResponse.json(refresh ? await runAllHealthProbes() : getHealthSnapshot());
}
