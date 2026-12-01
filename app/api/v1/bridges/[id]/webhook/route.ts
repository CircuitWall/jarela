/**
 * @public — `POST /api/v1/bridges/[id]/webhook`
 *
 * Inbound receiver for the `webhook` bridge kind. Accepts one strict JSON
 * event `{ type, data, role?, id? }` for an enabled webhook bridge; `type` is
 * the routing key matched against the bridge's routes, so an unrouted event
 * still returns 202 with `routed: false`. Optional `X-Jarela-Reply-Url`,
 * `X-Jarela-Reply-Token`, and `X-Jarela-Device-Name` headers carry the
 * per-delivery reply target; the validated target rides the event into the
 * adapter and is never logged or persisted. Network authentication stays with
 * the existing proxy gate (loopback or whitelisted Tailscale identity). The
 * handler returns as soon as the adapter queues the event and never awaits
 * the agent run.
 */
import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { getBridge } from "@/lib/stores/bridges";
import { deliverInboundWebhook } from "@/lib/bridges/runtime";
import {
  normalizeWebhookDeviceName,
  parseWebhookReplyToken,
  parseWebhookReplyUrl,
} from "@/lib/bridges/modules/webhook/reply-target";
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
  // Unknown, non-webhook, and disabled bridges share one answer so the
  // receiver never reveals which ids exist and which kind they are.
  if (!bridge || bridge.kind !== "webhook" || bridge.enabled !== 1) {
    return notFoundResponse("bridge not found");
  }

  // Allow media-type parameters (`application/json; charset=utf-8`).
  const contentType = (req.headers.get("content-type") ?? "").split(";")[0].trim().toLowerCase();
  if (contentType !== "application/json") {
    return errorResponse("content-type must be application/json", 415);
  }

  // Reject an oversized declared length before reading the body, then bound
  // the actual bytes read — a missing or lying header still hits the cap.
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
  if (!parsed.success) {
    return errorResponse(parsed.error.issues[0]?.message ?? "invalid body", 400);
  }
  const { type, data, role, id: bodyId } = parsed.data;

  if (Buffer.byteLength(JSON.stringify(data), "utf8") > MAX_DATA_BYTES) {
    return errorResponse(`data payload exceeds ${MAX_DATA_BYTES / 1024} KiB`, 400);
  }

  // Reply target headers are transport metadata: validate them here, hand the
  // target to the adapter on the event, and never log or persist the values.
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
  // Only a delivery that names a callback target gets a reply; everything
  // else keeps telemetry behavior and sends nothing back.
  const reply: WebhookReplyTarget | undefined = replyUrl
    ? { url: replyUrl, token: replyToken ?? null, deviceName: deviceName ?? null }
    : undefined;

  const headerId = req.headers.get("idempotency-key");
  if (headerId !== null && headerId.length > MAX_DELIVERY_ID_LENGTH) {
    return errorResponse(`Idempotency-Key must be at most ${MAX_DELIVERY_ID_LENGTH} characters`, 400);
  }
  // The body id wins; the header is the transport-level fallback.
  const deliveryId = bodyId ?? (headerId ? headerId : undefined);

  const event: WebhookEvent = {
    type,
    data,
    ...(role !== undefined ? { role } : {}),
    ...(deliveryId !== undefined ? { id: deliveryId } : {}),
    ...(reply !== undefined ? { reply } : {}),
  };

  // The adapter dedupes and dispatches fire-and-forget; this await only
  // covers queueing, never the agent run.
  const result = await deliverInboundWebhook(id, event);
  if (!result || !result.accepted) {
    return errorResponse("bridge is not running", 503);
  }

  return NextResponse.json(
    { accepted: true, routed: result.routed, duplicate: result.duplicate },
    { status: 202 },
  );
}
