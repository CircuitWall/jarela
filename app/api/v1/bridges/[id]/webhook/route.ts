/**
 * @public — `POST /api/v1/bridges/[id]/webhook`: inbound strict JSON event `{ type, data, role?, id? }`
 * routed by `type`. `X-Jarela-Reply-*` / `X-Jarela-Device-Name` headers carry the per-delivery
 * reply target, never logged or persisted. The proxy gate authenticates; the agent run is not awaited.
 */
import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { getBridge } from "@/lib/stores/bridges";
import { deliverInboundWebhook } from "@/lib/bridges/runtime";
import { normalizeWebhookDeviceName, parseWebhookReplyToken, parseWebhookReplyUrl } from "@/lib/bridges/modules/webhook/reply-target";
import { errorResponse, notFoundResponse } from "@/lib/api/responses";
import type { WebhookEvent, WebhookReplyTarget } from "@/lib/bridges/types";

interface Params { params: Promise<{ id: string }> }

const MAX_BODY_BYTES = 64 * 1024;
const MAX_DATA_BYTES = 32 * 1024;
const MAX_DELIVERY_ID_LENGTH = 200;

const EventSchema = z.strictObject({
  type: z.string().regex(/^[a-z0-9][a-z0-9._-]{0,119}$/),
  data: z.record(z.string(), z.unknown()),
  role: z.enum(["user", "counterpart", "system", "device"]).optional(),
  id: z.string().min(1).max(MAX_DELIVERY_ID_LENGTH).optional(),
});

function tooLarge(): NextResponse {
  return errorResponse(`request body exceeds ${MAX_BODY_BYTES / 1024} KiB`, 413);
}

export async function POST(req: NextRequest, { params }: Params) {
  const { id } = await params;
  const bridge = getBridge(id);
  // One answer for unknown, non-webhook, and disabled bridges: ids and kinds stay hidden.
  if (!bridge || bridge.kind !== "webhook" || bridge.enabled !== 1) return notFoundResponse("bridge not found");

  const contentType = (req.headers.get("content-type") ?? "").split(";")[0].trim().toLowerCase();
  if (contentType !== "application/json") return errorResponse("content-type must be application/json", 415);

  // Check the declared length, then the actual bytes — a missing or lying header still hits the cap.
  const declaredLength = Number(req.headers.get("content-length"));
  if (Number.isFinite(declaredLength) && declaredLength > MAX_BODY_BYTES) return tooLarge();
  const raw = await req.text();
  if (Buffer.byteLength(raw, "utf8") > MAX_BODY_BYTES) return tooLarge();

  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    return errorResponse("body must be valid JSON", 400);
  }

  const parsed = EventSchema.safeParse(json);
  if (!parsed.success) return errorResponse(parsed.error.issues[0]?.message ?? "invalid body", 400);
  const { type, data, role, id: bodyId } = parsed.data;

  if (Buffer.byteLength(JSON.stringify(data), "utf8") > MAX_DATA_BYTES) {
    return errorResponse(`data payload exceeds ${MAX_DATA_BYTES / 1024} KiB`, 400);
  }

  // Reply headers are transport metadata: validated here, never logged or persisted.
  const rawReplyUrl = req.headers.get("x-jarela-reply-url")?.trim() ?? "";
  const replyUrl = rawReplyUrl === "" ? null : parseWebhookReplyUrl(rawReplyUrl);
  if (rawReplyUrl !== "" && replyUrl === null) {
    return errorResponse("X-Jarela-Reply-Url must be an http(s) loopback URL", 400);
  }

  const rawReplyToken = req.headers.get("x-jarela-reply-token")?.trim() ?? "";
  const replyToken = parseWebhookReplyToken(rawReplyToken);
  if (rawReplyToken !== "" && replyToken === null) {
    return errorResponse("X-Jarela-Reply-Token must be at most 512 characters", 400);
  }

  const deviceName = normalizeWebhookDeviceName(req.headers.get("x-jarela-device-name"));
  const reply: WebhookReplyTarget | undefined = replyUrl
    ? { url: replyUrl, token: replyToken ?? null, deviceName: deviceName ?? null }
    : undefined;

  const headerId = req.headers.get("idempotency-key");
  if (headerId !== null && headerId.length > MAX_DELIVERY_ID_LENGTH) {
    return errorResponse(`Idempotency-Key must be at most ${MAX_DELIVERY_ID_LENGTH} characters`, 400);
  }
  const deliveryId = bodyId ?? (headerId ? headerId : undefined);

  const event: WebhookEvent = {
    type,
    data,
    ...(role !== undefined ? { role } : {}),
    ...(deliveryId !== undefined ? { id: deliveryId } : {}),
    ...(reply !== undefined ? { reply } : {}),
  };

  // The adapter dedupes and dispatches fire-and-forget; this await only covers queueing.
  const result = await deliverInboundWebhook(id, event);
  if (!result || !result.accepted) return errorResponse("bridge is not running", 503);

  return NextResponse.json({ accepted: true, routed: result.routed, duplicate: result.duplicate }, { status: 202 });
}
