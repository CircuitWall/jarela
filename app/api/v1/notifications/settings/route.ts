// UI-internal (ADR-0155): universal notification preferences (quiet hours).
// GET returns NotificationSettings; PATCH validates a strict partial body and persists it.

import { NextResponse } from "next/server";
import { notificationSettingsPatchSchema } from "@/api/notification-settings";
import { getNotificationSettings, setNotificationSettings } from "@/lib/stores/app-settings";
import { readJsonBody } from "@/app/api/v1/route-helpers";

export function GET() {
  return NextResponse.json(getNotificationSettings());
}

export async function PATCH(req: Request) {
  const parsed = await readJsonBody(req, notificationSettingsPatchSchema, {
    json: "bad-json",
    shape: "bad-body",
  });
  if (parsed instanceof NextResponse) return parsed;
  return NextResponse.json(setNotificationSettings(parsed));
}
