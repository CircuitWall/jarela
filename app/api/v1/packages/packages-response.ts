import { NextResponse } from "next/server";
import { getPackagesDir, type loadLangChainPackages } from "@/lib/tools/packages/langchain-packages";
import { listDefaultPackages } from "@/lib/tools/packages/default-packages";

export function packagesResponse({ registered, skipped, errors }: Awaited<ReturnType<typeof loadLangChainPackages>>) {
  return NextResponse.json({ packagesDir: getPackagesDir(), registered, skipped, errors, defaults: listDefaultPackages() });
}
