// UI-internal (ADR-0154): registers or updates one browser Web Push subscription.

import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { errorResponse, noStoreJson, validateBody } from "@/lib/api/responses";
import { savePushSubscription } from "@/lib/stores/push-subscriptions";
import { errorMessage } from "@/lib/utils/error";

const PushSubscriptionKeysSchema = z.strictObject({
  p256dh: z.string().min(1).max(512),
  auth: z.string().min(1).max(512),
});

const SubscribeSchema = z.strictObject({
  endpoint: z.string().url().max(4096),
  keys: PushSubscriptionKeysSchema,
  user_agent: z.string().max(300).optional(),
});

// The store re-validates the payload and prefixes its input rejections with
// "Push subscription " (for example a non-http(s) endpoint or blank keys).
// Those are still caller input; anything else is an internal failure whose
// message must not leave the server.
const STORE_VALIDATION_PREFIX = "Push subscription ";

function storeValidationMessage(error: unknown): string | null {
  const message = errorMessage(error);
  return message.startsWith(STORE_VALIDATION_PREFIX) ? message : null;
}

export async function POST(req: NextRequest) {
  const parsed = await validateBody(req, SubscribeSchema);
  if (parsed instanceof NextResponse) return parsed;
  try {
    const result = savePushSubscription({
      endpoint: parsed.endpoint,
      keys: parsed.keys,
      user_agent: parsed.user_agent,
    });
    return noStoreJson({ id: result.id, created: result.created });
  } catch (error) {
    const validationMessage = storeValidationMessage(error);
    if (validationMessage) return errorResponse(validationMessage, 400);
    return errorResponse("Failed to save push subscription", 500);
  }
}
