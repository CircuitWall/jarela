/**
 * @public — `POST /api/v1/models/[name]/compact-threads` `{ using, keep_last? }`: before a swap to a
 * smaller context window, warm-summarise the affected threads with the OLD provider snapshot `using`.
 */

import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { listAgentConfigs } from "@/lib/stores/agent-configs";
import { getDefaultModelConfig } from "@/lib/stores/model-config";
import { listThreadsByAgent, getRecentMessagesWindow } from "@/lib/stores/threads";
import { compactThreadWarmContext, isManualCompactionRunning, trackManualCompaction } from "@/lib/agents/warm-summary-background";
import { getProvider } from "@/lib/providers";
import type { ProviderParams } from "@/lib/providers/types";
import { errorMessage } from "@/lib/utils/error";
import { errorJson, errorResponse } from "@/lib/api/responses";

type Params = { params: Promise<{ name: string }> };

const Body = z.object({
  using: z.object({
    provider: z.string().min(1),
    model_id: z.string().min(1),
    params: z.record(z.string(), z.unknown()).optional(),
  }),
  keep_last: z.number().int().min(1).max(50).optional(),
});

export async function POST(req: NextRequest, { params }: Params) {
  const { name } = await params;
  const parsed = Body.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return errorJson({ error: parsed.error.message, code: "invalid_body" }, { status: 400 });
  const { using, keep_last = 8 } = parsed.data;

  let provider;
  try { provider = getProvider(using.provider); }
  catch (e) { return errorResponse(String(e instanceof Error ? e.message : e), 400); }

  // Agents bound to this config, plus unbound agents when it is the workspace default.
  const isDefault = getDefaultModelConfig()?.name === name;
  const agents = listAgentConfigs().filter((a) =>
    a.model_config_name === name || (isDefault && !a.model_config_name),
  );

  let compacted = 0;
  let skipped = 0;
  const errors: Array<{ thread_id: string; error: string }> = [];

  for (const agent of agents) {
    for (const t of listThreadsByAgent(agent.id, 200)) {
      // "foreground" only: run_error markers (ADR-0069) and automation must not poison the summary.
      const msgs = getRecentMessagesWindow(t.thread_id, 0, undefined, "foreground");
      if (msgs.length <= keep_last) { skipped += 1; continue; }
      const hotStart = msgs[msgs.length - keep_last]!;
      if (isManualCompactionRunning(t.thread_id)) { skipped += 1; continue; }
      try {
        const committed = await trackManualCompaction(t.thread_id, hotStart.seq, (attempt) =>
          compactThreadWarmContext(t.thread_id, hotStart.seq, {
            expectedHotSinceSeq: t.hot_since_seq ?? null,
            alignTopicBoundary: false,
            allowEmptySummary: true,
            attempt,
            providerOverride: { provider, modelId: using.model_id, params: (using.params ?? {}) as ProviderParams },
          }));
        if (committed) compacted += 1;
        else skipped += 1;
      } catch (e) {
        errors.push({ thread_id: t.thread_id, error: errorMessage(e) });
      }
    }
  }

  return NextResponse.json({ compacted, skipped, errors });
}
