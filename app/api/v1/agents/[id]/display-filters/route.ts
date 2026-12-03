import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import {
  getAgentConfig,
  getAgentDisplayFilters,
  updateAgentDisplayFilters,
  DISPLAY_FILTER_KEYS,
  DISPLAY_FILTER_DEFAULTS,
} from "@/lib/stores/agent-configs";
import { notFoundResponse, validateBody } from "@/lib/api/responses";
import { NOT_FOUND_ERRORS } from "@/lib/api/errors";

// ADR-0022: PUT `{ filters }` merges a partial map; null resets to the defaults.

type Params = { params: Promise<{ id: string }> };

const BoolMap = z.object(
  Object.fromEntries(DISPLAY_FILTER_KEYS.map((k) => [k, z.boolean().optional()])),
).strict();

const PutSchema = z.object({ filters: z.union([BoolMap, z.null()]) });

export async function GET(_req: NextRequest, { params }: Params) {
  const { id } = await params;
  if (!getAgentConfig(id)) return notFoundResponse(NOT_FOUND_ERRORS.AGENT);
  const filters = getAgentDisplayFilters(id) ?? DISPLAY_FILTER_DEFAULTS;
  return NextResponse.json({ filters, defaults: DISPLAY_FILTER_DEFAULTS });
}

export async function PUT(req: NextRequest, { params }: Params) {
  const { id } = await params;
  if (!getAgentConfig(id)) return notFoundResponse(NOT_FOUND_ERRORS.AGENT);
  const parsed = await validateBody(req, PutSchema);
  if (parsed instanceof NextResponse) return parsed;
  return NextResponse.json({ filters: updateAgentDisplayFilters(id, parsed.filters), defaults: DISPLAY_FILTER_DEFAULTS });
}
