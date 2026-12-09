/**
 * Bridge lifecycle manager: running adapters plus the latest status per
 * bridge, pinned to globalThis so dev HMR does not double-start.
 */

import { getBridge, listBridges, updateBridge } from "@/lib/stores/bridges";
import { publish as publishNotification } from "@/lib/notifications/bus";
import { getOrCreateGlobal } from "@/lib/utils/global-state";
import {
  handleInboundMessage,
  registerBridgeAdapter,
  resumeBridgeBatches,
  unregisterBridgeAdapter,
} from "./dispatcher";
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
  registerBridgeAdapter(adapter);
  adapter.onInboundMessage((msg) => handleInboundMessage(adapter, msg));
  adapter.onStatusChange((update) => {
    state.status.set(adapter.bridge_id, update);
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
    unregisterBridgeAdapter(bridge_id);
    updateBridge(bridge_id, { status: "error", last_error: errorMessage(err) });
    throw err;
  }
  // Re-arm persisted batches only once the adapter can deliver their turns.
  void resumeBridgeBatches(bridge_id).catch((err) => {
    console.error(`[bridge ${bridge_id}] failed to resume buffered batches:`, errorMessage(err));
  });
}

export async function stopBridge(bridge_id: string): Promise<void> {
  const adapter = state.adapters.get(bridge_id);
  state.adapters.delete(bridge_id);
  unregisterBridgeAdapter(bridge_id);
  state.status.delete(bridge_id);
  if (adapter) {
    try { await adapter.stop(); }
    catch (err) {
      console.error(`[bridge ${bridge_id}] stop failed:`, err);
    }
  }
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

/** Observed chats ([] when not running); kicks off a background refresh for the next poll. */
export function listBridgeChats(bridge_id: string) {
  const adapter = state.adapters.get(bridge_id);
  if (!adapter?.listChats) return [];
  void adapter.refreshChats?.().catch(() => { /* logged inside */ });
  return adapter.listChats();
}

/** Resolve a freeform identifier on a running bridge, else null. */
export async function lookupBridgeChat(bridge_id: string, input: string) {
  const adapter = state.adapters.get(bridge_id);
  if (!adapter?.lookupChat) return null;
  return adapter.lookupChat(input);
}

/**
 * Deliver one validated webhook event to a running bridge's adapter. Returns
 * null when the bridge is not running or does not accept webhooks; the flags
 * never wait on an agent run.
 */
export async function deliverInboundWebhook(
  bridge_id: string,
  event: WebhookEvent,
): Promise<WebhookDeliveryResult | null> {
  const adapter = state.adapters.get(bridge_id) as Partial<InboundWebhookAdapter> | undefined;
  if (typeof adapter?.deliverWebhookEvent !== "function") return null;
  return adapter.deliverWebhookEvent(event);
}

/** Boot hook; idempotent across Next.js dev HMR re-evaluation. */
export async function startAllBridges(): Promise<void> {
  if (state.started) return;
  state.started = true;
  for (const row of listBridges()) {
    if (row.enabled !== 1) continue;
    try {
      await startBridge(row.id);
    } catch (err) {
      console.error(`[bridge ${row.id}] failed to start at boot:`, errorMessage(err));
    }
  }
}

// Graceful shutdown: stop in parallel; bounded by the timeout in lib/lifecycle/shutdown.ts.
export async function stopAllBridges(): Promise<void> {
  const ids = Array.from(state.adapters.keys());
  await Promise.allSettled(ids.map((id) => stopBridge(id)));
  state.started = false;
}
