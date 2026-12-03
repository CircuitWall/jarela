import { NextResponse } from "next/server";
import { getLangChainCatalog } from "@/lib/tools/packages/langchain-catalog";

export function GET() {
  return NextResponse.json({ entries: getLangChainCatalog() });
}
