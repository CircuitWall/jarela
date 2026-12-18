// UI-internal (ADR-0154): Web Push configuration for the installed PWA.
// Exposes the VAPID public key and current subscription count; never cached.

import { NextRequest } from "next/server";
import { noStoreJson } from "@/lib/api/responses";
import { getPushPublicKey } from "@/lib/notifications/push";
import { pushSubscriptionCount } from "@/lib/stores/push-subscriptions";

export function GET(_req: NextRequest) {
  return noStoreJson({
    public_key: getPushPublicKey(),
    subscription_count: pushSubscriptionCount(),
  });
}
