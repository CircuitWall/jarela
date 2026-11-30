import type { BridgeModule } from "../../types";
import { SystemEventsBridgeAdapter } from "./adapter";

export const systemEventsBridgeModule: BridgeModule = {
  kind: "system-events",
  label: "System events",
  description: "Route Jarela system notifications (tasks, runs, health, bridges) to agents.",
  setupInstructions:
    "Enable the bridge, then add a route for the event types you want delivered. The route is the subscription — event types without a route are never forwarded. Enter a single event type, a comma-separated list (for example task_failed,health_alert), or * for every supported event.",
  remoteIdLabel: "Event type(s)",
  remoteIdPlaceholder: "task_failed,health_alert",
  chatDirectory: true,
  groupEventSubscriptions: false,
  attachmentDescription:
    "System events are delivered as text only. This bridge is inbound-only: the agent's run is the delivery, and nothing is sent back to the notification bus.",
  createAdapter: (bridgeId) => new SystemEventsBridgeAdapter(bridgeId),
  removeAuth: () => undefined,
};
