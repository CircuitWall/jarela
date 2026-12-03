/** @public — `GET /api/v1/providers`: registered provider names. See `docs/api.md`. */

import { cachedJson } from "@/lib/api/responses";
import { listProviderNames } from "@/lib/providers";

export async function GET() {
  return cachedJson(listProviderNames(), 300, 600);
}
