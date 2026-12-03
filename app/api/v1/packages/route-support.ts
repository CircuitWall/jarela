import { NextResponse } from "next/server";
import type { EnableGateResult } from "@/lib/dependencies/gate";
import { getPackagesDir, type loadLangChainPackages } from "@/lib/tools/packages/langchain-packages";
import { listDefaultPackages } from "@/lib/tools/packages/default-packages";

// 409 body for an enable refused by the dependency gate (ADR-0121).
export function dependencyBlockedResponse(gate: EnableGateResult): NextResponse {
  const { reason, resolution, install } = gate;
  return NextResponse.json({ status: "dependency_blocked", reason, resolution, install }, { status: 409 });
}

export function installSummary(gate: EnableGateResult) {
  return gate.install ? { status: gate.install.status, ran: gate.install.ran } : null;
}

export function packagesResponse({ registered, skipped, errors }: Awaited<ReturnType<typeof loadLangChainPackages>>) {
  return NextResponse.json({ packagesDir: getPackagesDir(), registered, skipped, errors, defaults: listDefaultPackages() });
}
