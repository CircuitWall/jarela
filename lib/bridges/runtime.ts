/**
 * Bridge lifecycle manager.
 *
 * Owns a `Map<bridge_id, BridgeAdapter>` plus a `Map<bridge_id, StatusUpdate>`
 * of the latest known status per bridge (so the HTTP status endpoint can
 * return live QR / connection state without consulting the adapter directly).
 *
 * - `startAllBridges()` — called at app boot; scans `bridges` for
 *   `enabled=1` rows and spins up their adapters.
 * - `startBridge(id)` / `stopBridge(id)` / `restartBridge(id)` — called from
 *   the HTTP layer (toggle enabled, re-pair, delete).
 *
 * Pinned to globalThis so dev HMR doesn't double-start (same pattern as
 * lib/scheduler/index.ts).
 */

import { getBridge, listBridges, updateBridge } from "@/lib/stores/bridges";
import { publish as publishNotification } from "@/lib/notifications/bus";
import { getOrCreateGlobal } from "@/lib/utils/global-state";
import { handleInboundMessage } from "./dispatcher";
import { getBridgeModule } from "./registry";
import type {
  BridgeAdapter,
  InboundWebhookAdapter,
  StatusUpdate,
  WebhookDeliveryResult,
  WebhookEvent,
} from "./types";
import { errorMessage } from "@/lib/utils/error";

interface RuntimeState {
  adapters: Map<string, BridgeAdapter>;
  status: Map<string, StatusUpdate>;
  started: boolean;
}
const state = getOrCreateGlobal<RuntimeState>("__jarela_bridges", () => ({
  adapters: new Map(),
  status: new Map(),
  started: false,
}));

function makeAdapter(bridge_id: string, kind: string): BridgeAdapter {
  const bridgeModule = getBridgeModule(kind);
  if (!bridgeModule) throw new Error(`Unknown bridge kind: ${kind}`);
  return bridgeModule.createAdapter(bridge_id);
}

export async function removeBridgeAuth(bridge_id: string): Promise<void> {
  const bridge = getBridge(bridge_id);
  if (!bridge) return;
  await getBridgeModule(bridge.kind)?.removeAuth(bridge_id);
}

function wireAdapter(adapter: BridgeAdapter): void {
  adapter.onInboundMessage((msg) => handleInboundMessage(adapter, msg));
  adapter.onStatusChange((update) => {
    state.status.set(adapter.bridge_id, update);
    // Persist the user-visible bits so they survive a process restart.
    const patch: Parameters<typeof updateBridge>[1] = {
      status: update.status,
      qr: update.qr_data_url ?? null,
      last_error: update.error ?? null,
    };
    if (update.paired_id !== undefined) patch.paired_id = update.paired_id;
    updateBridge(adapter.bridge_id, patch);
    publishNotification({
      type: "bridge_status",
      bridge_id: adapter.bridge_id,
      status: update.status,
      error: update.error ?? null,
      paired_id: update.paired_id ?? null,
      ts: Date.now(),
    });
  });
}

export async function startBridge(bridge_id: string): Promise<void> {
  if (state.adapters.has(bridge_id)) return;
  const row = getBridge(bridge_id);
  if (!row) throw new Error(`Bridge ${bridge_id} not found`);
  const adapter = makeAdapter(bridge_id, row.kind);
  state.adapters.set(bridge_id, adapter);
  wireAdapter(adapter);
  try {
    await adapter.start();
  } catch (err) {
    state.adapters.delete(bridge_id);
    const m = errorMessage(err);
    updateBridge(bridge_id, { status: "error", last_error: m });
    throw err;
  }
}

export async function stopBridge(bridge_id: string): Promise<void> {
  const adapter = state.adapters.get(bridge_id);
  state.adapters.delete(bridge_id);
  state.status.delete(bridge_id);
  if (adapter) {
    try { await adapter.stop(); }
    catch (err) {
      console.error(`[bridge ${bridge_id}] stop failed:`, err);
    }
  }
  // Persist that the bridge is down (in case status callback didn't fire).
  updateBridge(bridge_id, { status: "disconnected", qr: null });
}

export async function restartBridge(bridge_id: string): Promise<void> {
  await stopBridge(bridge_id);
  await startBridge(bridge_id);
}

export async function repairBridge(bridge_id: string): Promise<void> {
  const bridge = getBridge(bridge_id);
  if (!bridge) throw new Error(`Bridge ${bridge_id} not found`);
  const bridgeModule = getBridgeModule(bridge.kind);
  if (!bridgeModule?.pairing) throw new Error(`Bridge kind "${bridge.kind}" does not support pairing`);
  await stopBridge(bridge_id);
  await bridgeModule.removeAuth(bridge_id);
  updateBridge(bridge_id, { status: "disconnected", qr: null, last_error: null, paired_id: null });
  await startBridge(bridge_id);
}

export function getBridgeRuntimeStatus(bridge_id: string): StatusUpdate | null {
  return state.status.get(bridge_id) ?? null;
}

export function isBridgeRunning(bridge_id: string): boolean {
  return state.adapters.has(bridge_id);
}

/**
 * Snapshot of chats the adapter has observed since connecting. Returns []
 * when the bridge isn't running yet. Triggers a background refresh so that
 * subsequent calls see newly-fetched group metadata.
 */
export function listBridgeChats(bridge_id: string) {
  const adapter = state.adapters.get(bridge_id);
  if (!adapter?.listChats) return [];
  // Fire-and-forget — refreshChats hits a WS round-trip; HTTP shouldn't
  // wait. The next poll will pick up any new entries.
  void adapter.refreshChats?.().catch(() => { /* logged inside */ });
  return adapter.listChats();
}

/**
 * Look up a freeform phone number (or other identifier) against the bridge
 * and return the resolved chat if it exists, else null. Returns null also
 * if the bridge isn't running.
 */
export async function lookupBridgeChat(bridge_id: string, input: string) {
  const adapter = state.adapters.get(bridge_id);
  if (!adapter?.lookupChat) return null;
  return adapter.lookupChat(input);
}

function isInboundWebhookAdapter(adapter: BridgeAdapter): adapter is InboundWebhookAdapter {
  return typeof (adapter as Partial<InboundWebhookAdapter>).deliverWebhookEvent === "function";
}

/**
 * Deliver one validated webhook event to a running bridge's adapter.
 *
 * Returns null when the bridge is not running (no adapter in the lifecycle
 * map) or its module does not implement the inbound webhook extension, so
 * the HTTP receiver can answer without channel-specific knowledge.
 * Otherwise delegates to the adapter, which dedupes and dispatches
 * fire-and-forget; the returned accepted/duplicate/routed flags never wait
 * on an agent run.
 */
export async function deliverInboundWebhook(
  bridge_id: string,
  event: WebhookEvent,
): Promise<WebhookDeliveryResult | null> {
  const adapter = state.adapters.get(bridge_id);
  if (!adapter || !isInboundWebhookAdapter(adapter)) return null;
  return adapter.deliverWebhookEvent(event);
}

/**
 * Boot hook. Idempotent — safe to call from a layout module that may be
 * evaluated multiple times in Next.js dev HMR.
 */
export async function startAllBridges(): Promise<void> {
  if (state.started) return;
  state.started = true;
  const rows = listBridges();
  for (const row of rows) {
    if (row.enabled !== 1) continue;
    try {
      await startBridge(row.id);
    } catch (err) {
      const m = errorMessage(err);
      console.error(`[bridge ${row.id}] failed to start at boot:`, m);
      // updateBridge already happened inside startBridge's catch.
    }
  }
}

// Stop every running bridge. Called from the graceful-shutdown path so
// WhatsApp WS sockets etc. close cleanly before the process exits. We
// await in parallel — a single slow `adapter.stop()` shouldn't gate the
// others — but the whole call is still bounded by the outer shutdown
// timeout in `lib/lifecycle/shutdown.ts`.
export async function stopAllBridges(): Promise<void> {
  const ids = Array.from(state.adapters.keys());
  await Promise.allSettled(ids.map((id) => stopBridge(id)));
  state.started = false;
}
