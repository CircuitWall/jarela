import { errorMessage } from "@/lib/utils/error";
import type { BridgeAdapter, InboundHandler, InboundMessage, StatusHandler } from "./types";

/** Handler registration shared by every channel adapter. */
export abstract class BaseBridgeAdapter implements BridgeAdapter {
  protected inboundHandler: InboundHandler | null = null;
  protected statusHandler: StatusHandler | null = null;

  constructor(readonly bridge_id: string) {}

  onInboundMessage(handler: InboundHandler): void {
    this.inboundHandler = handler;
  }

  onStatusChange(handler: StatusHandler): void {
    this.statusHandler = handler;
  }

  abstract start(): Promise<void>;
  abstract stop(): Promise<void>;
  abstract sendText(remote_jid: string, text: string): Promise<void>;
  abstract sendTyping(remote_jid: string, typing: boolean): Promise<void>;
}

/** Connectionless adapter: start/stop only flip `running` and report status. */
export abstract class InProcessBridgeAdapter extends BaseBridgeAdapter {
  protected running = false;

  async start(): Promise<void> {
    if (this.running) return;
    this.running = true;
    this.onStart();
    this.statusHandler?.({ status: "connected" });
  }

  async stop(): Promise<void> {
    if (!this.running) return;
    this.running = false;
    this.onStop();
    this.statusHandler?.({ status: "disconnected" });
  }

  protected onStart(): void {}

  protected onStop(): void {}

  /** Hand a message to the dispatcher without awaiting the agent run. */
  protected dispatchDetached(handler: InboundHandler, msg: InboundMessage, failure: string): void {
    void Promise.resolve(handler(msg)).catch((err) => {
      console.error(`[bridge ${this.bridge_id}] ${failure}:`, errorMessage(err));
    });
  }
}

/** Insert `key` as the newest entry and evict the oldest beyond `limit`. */
export function setBounded<K, V>(map: Map<K, V>, key: K, value: V, limit: number): void {
  map.delete(key);
  map.set(key, value);
  while (map.size > limit) map.delete(map.keys().next().value as K);
}
