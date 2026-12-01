import { describe, expect, it } from "vitest";
import { getBridgeModule, isBridgeKind, listBridgeModules } from "./registry";

describe("bridge module registry", () => {
  it("exposes public metadata without adapter functions", () => {
    const modules = listBridgeModules();
    expect(modules).toHaveLength(3);
    const whatsapp = modules.find((module) => module.kind === "whatsapp");
    expect(whatsapp).toMatchObject({
      kind: "whatsapp",
      label: "WhatsApp",
      chatDirectory: true,
      groupEventSubscriptions: true,
      pairing: { actionLabel: "Re-pair" },
    });
    expect(modules.find((module) => module.kind === "system-events")).toMatchObject({
      kind: "system-events",
      label: "System events",
      chatDirectory: true,
      groupEventSubscriptions: false,
      remoteIdLabel: "Event type(s)",
    });
    const webhook = modules.find((module) => module.kind === "webhook");
    expect(webhook).toMatchObject({
      kind: "webhook",
      label: "Webhook",
      chatDirectory: true,
      groupEventSubscriptions: false,
      remoteIdLabel: "Event type(s)",
      remoteIdPlaceholder: "example.user_message,example.*",
    });
    // Inbound-only: no pairing flow, no chat lookup, and no QR/scan metadata.
    expect(webhook?.pairing).toBeUndefined();
    expect(webhook?.chatLookup).toBeUndefined();
    for (const bridgeModule of modules) {
      expect("createAdapter" in bridgeModule).toBe(false);
      expect("removeAuth" in bridgeModule).toBe(false);
    }
  });

  it("validates bridge kinds and resolves their modules", () => {
    expect(isBridgeKind("whatsapp")).toBe(true);
    expect(isBridgeKind("system-events")).toBe(true);
    expect(isBridgeKind("webhook")).toBe(true);
    expect(getBridgeModule("whatsapp")?.createAdapter).toBeTypeOf("function");
    expect(getBridgeModule("system-events")?.createAdapter).toBeTypeOf("function");
    expect(getBridgeModule("webhook")?.createAdapter).toBeTypeOf("function");
    expect(isBridgeKind("unknown-channel")).toBe(false);
    expect(getBridgeModule("unknown-channel")).toBeUndefined();
  });
});
