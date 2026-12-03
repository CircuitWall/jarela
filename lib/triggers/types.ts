interface TriggerFiringBase {
  id: string;
  kind: string;
  meta?: Record<string, unknown>;
}

export interface PromptFiring extends TriggerFiringBase {
  mode: "prompt";
  agentId: string;
  prompt: string;
  silent?: boolean;
  category?: string;
}

export interface ScriptFiring extends TriggerFiringBase {
  mode: "script";
  script: string;
  args?: Record<string, unknown>;
}

export type TriggerFiring = PromptFiring | ScriptFiring;

export interface TriggerOutcome {
  status: "done" | "skipped" | "error" | "expired" | "cancelled";
  preview: string;
  threadId: string;
  error?: string;
  cancelActor?: "user" | "system";
  cancelDetail?: string;
}

export interface TriggerHandler {
  kind: string;
  getDueFirings(asOf: Date): TriggerFiring[] | Promise<TriggerFiring[]>;
  markFired(firing: TriggerFiring, outcome: TriggerOutcome): void | Promise<void>;
  start?(): void | Promise<void>;
  stop?(): void | Promise<void>;
  sync?(): void | Promise<void>;
}
