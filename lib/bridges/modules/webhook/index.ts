import type { BridgeModule } from "../../types";
import { WebhookBridgeAdapter } from "./adapter";

export const webhookBridgeModule: BridgeModule = {
  kind: "webhook",
  label: "Webhook",
  description: "Receive inbound JSON events from an external system and reply through a per-delivery callback URL.",
  setupInstructions:
    'Enable the bridge, then POST JSON to /api/v1/bridges/<bridge id>/webhook with the shape { "type": "example.user_message", "data": { ... }, "role"?: "user" | "counterpart" | "device" | "system", "id"?: "..." }. The type is the routing key: add a route whose remote id is the exact event type, a comma-separated list of exact types or wildcard patterns (for example example.user_message,example.*), or * for every event. In a pattern, * matches any characters, so example.* covers example.user_message and example.activity. The bridge is bidirectional. To receive replies, include X-Jarela-Reply-Url with a loopback http(s) URL (localhost, 127.0.0.0/8, or [::1]); optionally add X-Jarela-Reply-Token (a bearer token used verbatim on replies) and X-Jarela-Device-Name (the sender label shown in the prompt and chat card). The agent POSTs { "type": "reply", "bridge_id", "remote_jid", "text" } back to that URL after the run, plus best-effort typing events. A chat sender sets role "device" so the agent answers normally in its own voice; events default to role "system" and are treated as operational context. A delivery without X-Jarela-Reply-Url sends nothing back.',
  remoteIdLabel: "Event type(s)",
  remoteIdPlaceholder: "example.user_message,example.*",
  chatDirectory: true,
  groupEventSubscriptions: false,
  attachmentDescription:
    "Webhook events are delivered as text only: the event's data object is serialized into the message body as JSON, truncated when very large. Attachments are not supported. Replies and typing indicators are posted as JSON to the loopback callback URL supplied by the delivery's X-Jarela-Reply-Url header; a delivery without that header sends nothing back.",
  createAdapter: (bridgeId) => new WebhookBridgeAdapter(bridgeId),
  removeAuth: () => undefined,
};
