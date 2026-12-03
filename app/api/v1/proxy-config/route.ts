import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { deleteProxyConfig, getProxyConfigStatus, saveProxyConfig } from "@/lib/stores/proxy-config";
import { applyProxyConfigFromDb, envProxyWasSetAtBoot } from "@/lib/proxy/dispatcher";
import { validateBody } from "@/lib/api/responses";

// ADR-0009. Writes apply to the next outbound request without a restart.

const InputSchema = z.object({
  mode: z.enum(["off", "manual", "system"]),
  scheme: z.enum(["http", "https"]).optional().default("http"),
  host: z.string().nullish(),
  port: z.number().int().positive().max(65535).nullish(),
  username: z.string().nullish(),
  password: z.string().nullish(),
  no_proxy: z.string().nullish(),
  ca_bundle: z.string().nullish(),
});

export function GET() {
  return NextResponse.json({ config: getProxyConfigStatus(), env_override: envProxyWasSetAtBoot() });
}

export async function PUT(req: NextRequest) {
  const parsed = await validateBody(req, InputSchema);
  if (parsed instanceof NextResponse) return parsed;
  const result = saveProxyConfig(parsed);
  if ("error" in result) return NextResponse.json(result, { status: 400 });
  const apply = await applyProxyConfigFromDb();
  return NextResponse.json({ config: result, applied: apply, env_override: envProxyWasSetAtBoot() });
}

export async function DELETE() {
  const removed = deleteProxyConfig();
  const apply = await applyProxyConfigFromDb();
  return NextResponse.json({ deleted: removed, applied: apply, env_override: envProxyWasSetAtBoot() });
}
