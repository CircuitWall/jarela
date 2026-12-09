// @vitest-environment jsdom
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Bridge, BridgeBatchGroup, BridgeModuleInfo, BridgeRoute } from "@/api/types";
import { BridgeEditor } from "./BridgeEditor";

const mocks = vi.hoisted(() => ({
  status: vi.fn(), pair: vi.fn(), chats: vi.fn(), lookup: vi.fn(),
  agents: vi.fn(), models: vi.fn(), create: vi.fn(), update: vi.fn(), remove: vi.fn(),
  addIgnore: vi.fn(), removeIgnore: vi.fn(), patch: vi.fn(), toggle: vi.fn(),
  rename: vi.fn(), confirm: vi.fn(), toast: vi.fn(), routes: vi.fn(), batches: vi.fn(),
}));
vi.mock("@/api/client", () => ({
  api: {
    bridges: { status: mocks.status, pair: mocks.pair, chats: mocks.chats, lookup: mocks.lookup },
    agents: { list: mocks.agents }, models: { list: mocks.models },
  },
}));
vi.mock("@/hooks/useBridges", () => ({
  useBridgeRoutes: () => ({ routes: mocks.routes(), create: mocks.create, update: mocks.update, remove: mocks.remove }),
  useBridgeIgnores: () => ({ ignores: [], add: mocks.addIgnore, remove: mocks.removeIgnore }),
  useBridgeBatches: () => ({ groups: mocks.batches(), refresh: vi.fn() }),
}));
vi.mock("@/lib/ui/confirm", () => ({ confirmAction: mocks.confirm }));
vi.mock("@/lib/ui/error-report", () => ({ pushErrorToast: mocks.toast }));

const bridge: Bridge = {
  id: "synthetic-bridge", kind: "synthetic", name: "Synthetic bridge", status: "connected",
  enabled: false, last_error: null, paired_id: null, created_at: "", updated_at: "",
  event_subscriptions: { group_profile_updates: false, group_participants_updates: false },
};
const moduleInfo: BridgeModuleInfo = {
  kind: "synthetic", label: "Synthetic", description: "", setupInstructions: "",
  remoteIdLabel: "Remote ID", remoteIdPlaceholder: "chat@example.test",
  chatDirectory: true, groupEventSubscriptions: true,
  chatLookup: { inputType: "text", placeholder: "Find identity", notFoundMessage: "No synthetic match", description: "" },
  pairing: { actionLabel: "Pair again", confirmMessage: "Synthetic pairing?", qrAlt: "Pairing code", qrInstructions: "" },
};

const existingRoute: BridgeRoute = {
  id: "route-existing",
  bridge_id: bridge.id,
  remote_jid: "synthetic-existing-chat",
  agent_id: "agent-1",
  label: null,
  silent_mode: false,
  respond_to: "counterpart",
  batch_window_ms: 0,
  batch_cap_tokens: 8000,
  created_at: "",
  updated_at: "",
};

function pendingBatch(overrides: Partial<BridgeBatchGroup> = {}): BridgeBatchGroup {
  return {
    bridge_id: bridge.id,
    route_id: existingRoute.id,
    remote_jid: existingRoute.remote_jid,
    sender_name: "Synthetic sender",
    count: 1,
    chars: 40,
    estimated_tokens: 10,
    first_received_at: "2026-12-09T14:00:00.000Z",
    flush_at: "2026-12-09T14:30:00.000Z",
    ...overrides,
  };
}

function renderEditor() {
  return render(<BridgeEditor bridge={bridge} module={moduleInfo} onBack={vi.fn()}
    onRename={mocks.rename} onToggleEnabled={mocks.toggle} onPatch={mocks.patch} />);
}

const webhookModule: BridgeModuleInfo = {
  kind: "webhook", label: "Webhook", description: "", setupInstructions: "",
  remoteIdLabel: "Event type(s)", remoteIdPlaceholder: "example.user_message,example.*",
  chatDirectory: true, groupEventSubscriptions: false,
};
const webhookBridge: Bridge = { ...bridge, id: "webhook-bridge", kind: "webhook", name: "Webhook bridge" };

function renderWebhookEditor() {
  return render(<BridgeEditor bridge={webhookBridge} module={webhookModule} onBack={vi.fn()}
    onRename={mocks.rename} onToggleEnabled={mocks.toggle} onPatch={mocks.patch} />);
}

function section(title: string) {
  return within(screen.getByText(title, { selector: "h3" }).closest("section")!);
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.status.mockResolvedValue({ status: "connected" });
  mocks.chats.mockResolvedValue({ chats: [], running: true });
  mocks.agents.mockResolvedValue([{ id: "agent-1", name: "Synthetic listener", model_config_name: null }]);
  mocks.models.mockResolvedValue([]);
  mocks.routes.mockReturnValue([]);
  mocks.batches.mockReturnValue([]);
  mocks.confirm.mockResolvedValue(true);
  mocks.pair.mockResolvedValue({});
  mocks.patch.mockResolvedValue({});
  mocks.create.mockResolvedValue({});
});

afterEach(() => vi.useRealTimers());

it("polls chat directories only while either add form is active and stops on cleanup", async () => {
  vi.useFakeTimers();
  let view: ReturnType<typeof render>;
  await act(async () => { view = renderEditor(); });
  expect(mocks.chats).not.toHaveBeenCalled();
  await act(async () => { fireEvent.click(section("Routes").getByRole("button", { name: "Add" })); });
  expect(mocks.chats).toHaveBeenCalledTimes(1);
  await act(async () => { await vi.advanceTimersByTimeAsync(4000); });
  expect(mocks.chats).toHaveBeenCalledTimes(2);
  await act(async () => { fireEvent.click(section("Routes").getByRole("button", { name: "Cancel" })); });
  await act(async () => { await vi.advanceTimersByTimeAsync(4000); });
  expect(mocks.chats).toHaveBeenCalledTimes(2);
  await act(async () => { fireEvent.click(section("Ignored chats").getByRole("button", { name: "Add" })); });
  expect(mocks.chats).toHaveBeenCalledTimes(3);
  view!.unmount();
  await act(async () => { await vi.advanceTimersByTimeAsync(8000); });
  expect(mocks.chats).toHaveBeenCalledTimes(3);
});

it("looks up a chat, keeps its selected metadata and creates the same route payload", async () => {
  mocks.lookup.mockResolvedValue({ chat: { remote_jid: "synthetic-chat", name: "Synthetic support" } });
  renderEditor();
  fireEvent.click(section("Routes").getByRole("button", { name: "Add" }));
  fireEvent.change(screen.getByPlaceholderText("Find identity"), { target: { value: " synthetic lookup " } });
  fireEvent.click(screen.getByRole("button", { name: "Find" }));
  expect(await screen.findByText("Synthetic support")).toBeTruthy();
  fireEvent.change(section("Routes").getByRole("combobox"), { target: { value: "agent-1" } });
  fireEvent.click(screen.getByRole("button", { name: "Add route" }));
  await waitFor(() => expect(mocks.create).toHaveBeenCalledWith({
    remote_jid: "synthetic-chat", agent_id: "agent-1", label: "Synthetic support",
  }));
  expect(mocks.lookup).toHaveBeenCalledWith(bridge.id, "synthetic lookup");
  await waitFor(() => expect(screen.queryByRole("button", { name: "Add route" })).toBeNull());
});

it("creates a catch-all without requiring a synced chat", async () => {
  renderEditor();
  fireEvent.click(section("Routes").getByRole("button", { name: "Add" }));
  fireEvent.click(screen.getByRole("checkbox", { name: /Catch everything else/ }));
  await screen.findByRole("option", { name: /Synthetic listener/ });
  fireEvent.change(section("Routes").getByRole("combobox"), { target: { value: "agent-1" } });
  fireEvent.click(screen.getByRole("button", { name: "Add route" }));
  await waitFor(() => expect(mocks.create).toHaveBeenCalledWith({
    remote_jid: "*", agent_id: "agent-1", label: "Catch-all",
  }));
});

it("keeps an agent available in the add-route picker when it already serves another route", async () => {
  mocks.routes.mockReturnValue([existingRoute]);
  renderEditor();
  expect(await section("Routes").findByText("synthetic-existing-chat")).toBeTruthy();

  fireEvent.click(section("Routes").getByRole("button", { name: "Add" }));
  fireEvent.click(screen.getByRole("button", { name: /Enter Remote ID manually/ }));
  fireEvent.change(screen.getByPlaceholderText(moduleInfo.remoteIdPlaceholder), {
    target: { value: "synthetic-second-chat" },
  });

  // The add-route picker is the select with the "Select agent…" placeholder.
  // It must list agent-1 even though the existing route already targets it.
  const addAgentSelect = section("Routes").getAllByRole("combobox").find(
    (el) => within(el).queryByRole("option", { name: "Select agent…" }) !== null,
  );
  expect(addAgentSelect).toBeTruthy();
  expect(await within(addAgentSelect!).findByRole("option", { name: /Synthetic listener/ })).toBeTruthy();

  fireEvent.change(addAgentSelect!, { target: { value: "agent-1" } });
  fireEvent.click(screen.getByRole("button", { name: "Add route" }));
  await waitFor(() => expect(mocks.create).toHaveBeenCalledWith({
    remote_jid: "synthetic-second-chat", agent_id: "agent-1", label: null,
  }));
});

it("offers the device reply trigger and persists the selection", async () => {
  mocks.routes.mockReturnValue([existingRoute]);
  mocks.update.mockResolvedValue({});
  renderEditor();
  const routes = section("Routes");
  expect(await routes.findByText("synthetic-existing-chat")).toBeTruthy();

  // The reply-trigger select is the combobox carrying the device option; the
  // agent picker is a separate combobox in the same route row.
  const respondTo = routes.getAllByRole("combobox").find(
    (el) => within(el).queryByRole("option", { name: "Device / companion chat" }) !== null,
  );
  expect(respondTo).toBeTruthy();
  expect(within(respondTo!).getByRole("option", { name: "Other participants" })).toBeTruthy();
  expect(within(respondTo!).getByRole("option", { name: "Me" })).toBeTruthy();

  fireEvent.change(respondTo!, { target: { value: "device" } });
  await waitFor(() => expect(mocks.update).toHaveBeenCalledWith(existingRoute.id, { respond_to: "device" }));
});

it("pairs before enabling a paused bridge and preserves individual subscription patches", async () => {
  renderEditor();
  fireEvent.click(screen.getByRole("button", { name: "Pair again" }));
  await waitFor(() => expect(mocks.toggle).toHaveBeenCalledOnce());
  expect(mocks.pair).toHaveBeenCalledWith(bridge.id);
  expect(mocks.pair.mock.invocationCallOrder[0]).toBeLessThan(mocks.toggle.mock.invocationCallOrder[0]);
  fireEvent.click(screen.getByRole("checkbox", { name: /Group profile\/settings updates/ }));
  await waitFor(() => expect(mocks.patch).toHaveBeenCalledWith({
    event_subscriptions: { group_profile_updates: true },
  }));
});

it("trims manually ignored chats and retains the input on API failure", async () => {
  mocks.addIgnore.mockRejectedValueOnce(new Error("Synthetic ignore failure")).mockResolvedValueOnce({});
  renderEditor();
  fireEvent.click(section("Ignored chats").getByRole("button", { name: "Add" }));
  const input = screen.getByPlaceholderText(moduleInfo.remoteIdPlaceholder);
  fireEvent.change(input, { target: { value: " synthetic-private-chat " } });
  fireEvent.click(screen.getByRole("button", { name: "Ignore" }));
  expect(await screen.findByText("Synthetic ignore failure")).toBeTruthy();
  expect(input).toHaveProperty("value", " synthetic-private-chat ");
  fireEvent.click(screen.getByRole("button", { name: "Ignore" }));
  await waitFor(() => expect(input).toHaveProperty("value", ""));
  expect(mocks.addIgnore).toHaveBeenLastCalledWith({ remote_jid: "synthetic-private-chat", label: null });
});

it("does not enable the bridge when pairing fails", async () => {
  mocks.pair.mockRejectedValueOnce(new Error("Synthetic pairing failure"));
  renderEditor();
  fireEvent.click(screen.getByRole("button", { name: "Pair again" }));
  await waitFor(() => expect(mocks.toast).toHaveBeenCalledWith(expect.objectContaining({
    title: "Couldn't re-pair bridge",
  })));
  expect(mocks.toggle).not.toHaveBeenCalled();
  expect(screen.getByRole("button", { name: "Pair again" })).toHaveProperty("disabled", false);
});

it("multi-selects event types for a webhook route", async () => {
  mocks.chats.mockResolvedValue({
    chats: [
      { remote_jid: "pet.user_message", name: "User message" },
      { remote_jid: "pet.activity", name: "Activity" },
    ],
    running: true,
  });
  renderWebhookEditor();
  fireEvent.click(section("Routes").getByRole("button", { name: "Add" }));
  fireEvent.click(await screen.findByRole("button", { name: /User message/ }));
  fireEvent.click(screen.getByRole("button", { name: /Activity/ }));

  expect(screen.getByRole("button", { name: /User message/, pressed: true })).toBeTruthy();
  expect(screen.getByRole("button", { name: /Activity/, pressed: true })).toBeTruthy();

  fireEvent.change(section("Routes").getByRole("combobox"), { target: { value: "agent-1" } });
  fireEvent.click(screen.getByRole("button", { name: "Add route" }));
  await waitFor(() => expect(mocks.create).toHaveBeenCalledWith({
    remote_jid: "pet.user_message,pet.activity",
    agent_id: "agent-1",
    label: "User message",
  }));
});

it("deselects an event type when it is clicked again", async () => {
  mocks.chats.mockResolvedValue({
    chats: [{ remote_jid: "pet.user_message", name: "User message" }],
    running: true,
  });
  renderWebhookEditor();
  fireEvent.click(section("Routes").getByRole("button", { name: "Add" }));
  const eventType = await screen.findByRole("button", { name: /User message/ });
  fireEvent.click(eventType);
  expect(eventType.getAttribute("aria-pressed")).toBe("true");
  fireEvent.click(eventType);
  expect(eventType.getAttribute("aria-pressed")).toBe("false");
  expect(screen.getByRole("button", { name: "Add route" })).toHaveProperty("disabled", true);
});

it("hides event types already covered by a comma-list route", async () => {
  mocks.routes.mockReturnValue([{ ...existingRoute, remote_jid: "pet.user_message,pet.activity" }]);
  mocks.chats.mockResolvedValue({
    chats: [
      { remote_jid: "pet.user_message", name: "User message" },
      { remote_jid: "pet.activity", name: "Activity" },
      { remote_jid: "pet.other", name: "Other event" },
    ],
    running: true,
  });
  renderWebhookEditor();
  fireEvent.click(section("Routes").getByRole("button", { name: "Add" }));
  expect(await screen.findByRole("button", { name: /Other event/ })).toBeTruthy();
  expect(screen.queryByRole("button", { name: /User message/ })).toBeNull();
  expect(screen.queryByRole("button", { name: /Activity/ })).toBeNull();
});

it("replaces the selection for chat channels", async () => {
  mocks.chats.mockResolvedValue({
    chats: [
      { remote_jid: "chat-a", name: "Chat A" },
      { remote_jid: "chat-b", name: "Chat B" },
    ],
    running: true,
  });
  renderEditor();
  fireEvent.click(section("Routes").getByRole("button", { name: "Add" }));
  fireEvent.click(await screen.findByRole("button", { name: /Chat A/ }));
  fireEvent.click(screen.getByRole("button", { name: /Chat B/ }));
  expect(screen.getByRole("button", { name: /Chat B/, pressed: true })).toBeTruthy();
  expect(screen.getByRole("button", { name: /Chat A/, pressed: false })).toBeTruthy();

  fireEvent.change(section("Routes").getByRole("combobox"), { target: { value: "agent-1" } });
  fireEvent.click(screen.getByRole("button", { name: "Add route" }));
  await waitFor(() => expect(mocks.create).toHaveBeenCalledWith({
    remote_jid: "chat-b",
    agent_id: "agent-1",
    // The label is only auto-filled once; switching chats keeps the first name.
    label: "Chat A",
  }));
});

it("shows the batch window control off with per-message copy", async () => {
  mocks.routes.mockReturnValue([existingRoute]);
  renderEditor();
  expect(await screen.findByText("synthetic-existing-chat")).toBeTruthy();

  const batchWindow = screen.getByRole("combobox", { name: "Batch window" });
  expect(batchWindow).toHaveProperty("value", "0");
  expect(within(batchWindow).getByRole("option", { name: "Off" })).toBeTruthy();
  expect(screen.getByText(/every message runs its own agent turn/i)).toBeTruthy();
  expect(screen.queryByText("Nothing held right now.")).toBeNull();
});

it("persists the selected batch window through the route update", async () => {
  mocks.routes.mockReturnValue([existingRoute]);
  renderEditor();
  const batchWindow = await screen.findByRole("combobox", { name: "Batch window" });

  fireEvent.change(batchWindow, { target: { value: "3600000" } });
  await waitFor(() => expect(mocks.update).toHaveBeenCalledWith(
    existingRoute.id,
    { batch_window_ms: 3_600_000 },
  ));
  expect(screen.queryByText("Nothing held right now.")).toBeNull();
});

it("explains the benefit, delay, and derived cap for an enabled window", async () => {
  mocks.routes.mockReturnValue([{ ...existingRoute, batch_window_ms: 3_600_000 }]);
  renderEditor();
  const batchWindow = await screen.findByRole("combobox", { name: "Batch window" });
  expect(batchWindow).toHaveProperty("value", "3600000");

  const copy = screen.getByText(/each sender's messages are held and answered once per window/i);
  expect(copy.textContent).toContain("Fewer agent turns");
  expect(copy.textContent).toContain("Replies arrive up to the window late.");
  // The cap is rendered through toLocaleString(), so derive the expected grouping the same way.
  expect(copy.textContent).toContain(
    `Capped at ≈${(8000).toLocaleString()} tokens per sender batch`,
  );
  expect(screen.getByText("Nothing held right now.")).toBeTruthy();
});

it("estimates held messages and the next flush from this route's batches only", async () => {
  mocks.routes.mockReturnValue([{ ...existingRoute, batch_window_ms: 1_800_000 }]);
  mocks.batches.mockReturnValue([
    pendingBatch({ count: 2, estimated_tokens: 400, flush_at: "2026-12-09T15:30:00.000Z" }),
    pendingBatch({ count: 1, estimated_tokens: 100, flush_at: "2026-12-09T14:05:00.000Z" }),
    // Another route's group must not change this row's totals or flush time.
    pendingBatch({ route_id: "route-other", count: 9, estimated_tokens: 9000, flush_at: "2026-12-09T13:00:00.000Z" }),
  ]);
  renderEditor();
  const flush = new Date("2026-12-09T14:05:00.000Z")
    .toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });

  expect(await screen.findByText(
    `Holding 3 message(s) from 2 sender batch(es) ≈ 500 tokens · next flush ${flush}`,
  )).toBeTruthy();
  expect(screen.queryByText("Nothing held right now.")).toBeNull();
});

it("preserves a stored window that is not a preset as a custom option", async () => {
  mocks.routes.mockReturnValue([{ ...existingRoute, batch_window_ms: 90_000 }]);
  renderEditor();
  const batchWindow = await screen.findByRole("combobox", { name: "Batch window" });
  expect(batchWindow).toHaveProperty("value", "90000");
  expect(within(batchWindow).getByRole("option", { name: "Custom (1 minute 30 seconds)" })).toBeTruthy();
  const copy = screen.getByText(/each sender's messages are held and answered once per window/i);
  expect(copy.textContent).toContain(
    `Capped at ≈${(8000).toLocaleString()} tokens per sender batch`,
  );
});
