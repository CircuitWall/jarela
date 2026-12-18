// UI-internal (ADR-0154): removes one browser Web Push subscription by id.

import { NextRequest } from "next/server";
import { noStoreJson } from "@/lib/api/responses";
import { deletePushSubscription } from "@/lib/stores/push-subscriptions";

type Context = { params: Promise<{ id: string }> };

export async function DELETE(_req: NextRequest, context: Context) {
  const { id } = await context.params;
  return noStoreJson({ deleted: deletePushSubscription(id) });
}
