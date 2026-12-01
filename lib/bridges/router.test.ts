import { describe, it, expect, vi, beforeEach } from "vitest";
import type { BridgeRouteRow } from "@/lib/stores/bridges";

const findRouteMock = vi.fn();
const isIgnoredMock = vi.fn();
const listRoutesMock = vi.fn();
vi.mock("@/lib/stores/bridges", () => ({
  findRoute: (...args: unknown[]) => findRouteMock(...args),
  isIgnored: (...args: unknown[]) => isIgnoredMock(...args),
  listRoutes: (...args: unknown[]) => listRoutesMock(...args),
}));

import { resolveRoute } from "./router";

beforeEach(() => {
  findRouteMock.mockReset();
  isIgnoredMock.mockReset();
  listRoutesMock.mockReset();
  isIgnoredMock.mockReturnValue(false);
  listRoutesMock.mockReturnValue([]);
});

const route = (over: Partial<BridgeRouteRow>): BridgeRouteRow => ({
  bridge_id: "b",
  remote_jid: "j",
  agent_id: "a",
  silent_mode: 0,
  ...over,
} as unknown as BridgeRouteRow);

describe("resolveRoute", () => {
  it("returns the exact route when one exists for (bridge, jid)", () => {
    const exact = route({ remote_jid: "55@c.us", agent_id: "alice" });
    findRouteMock.mockImplementation((_b: string, j: string) => (j === "55@c.us" ? exact : null));
    expect(resolveRoute("b", "55@c.us")).toBe(exact);
  });

  it("falls back to the bridge-level catch-all (remote_jid='*') when no exact match", () => {
    const star = route({ remote_jid: "*", agent_id: "triage" });
    findRouteMock.mockImplementation((_b: string, j: string) => (j === "*" ? star : null));
    expect(resolveRoute("b", "missing@c.us")).toBe(star);
  });

  it("returns null when neither exact nor catch-all match", () => {
    findRouteMock.mockReturnValue(null);
    expect(resolveRoute("b", "x")).toBeNull();
  });

  it("prefers exact over catch-all when both exist", () => {
    const exact = route({ remote_jid: "x", agent_id: "exact" });
    const star = route({ remote_jid: "*", agent_id: "fallback" });
    findRouteMock.mockImplementation((_b: string, j: string) => (j === "x" ? exact : j === "*" ? star : null));
    expect(resolveRoute("b", "x")?.agent_id).toBe("exact");
  });

  it("matches a comma-separated route as a filter group", () => {
    const grouped = route({ remote_jid: "task_failed, health_alert", agent_id: "watcher" });
    findRouteMock.mockReturnValue(null);
    listRoutesMock.mockReturnValue([grouped]);
    expect(resolveRoute("b", "task_failed")).toBe(grouped);
    expect(resolveRoute("b", "health_alert")).toBe(grouped);
    expect(resolveRoute("b", "task_completed")).toBeNull();
  });

  it("prefers the catch-all over a comma-separated route", () => {
    const star = route({ remote_jid: "*", agent_id: "fallback" });
    const grouped = route({ remote_jid: "task_failed,health_alert", agent_id: "watcher" });
    findRouteMock.mockImplementation((_b: string, j: string) => (j === "*" ? star : null));
    listRoutesMock.mockReturnValue([grouped]);
    expect(resolveRoute("b", "task_failed")?.agent_id).toBe("fallback");
  });

  it("returns null when the chat is on the bridge's ignore list, even with a matching exact route", () => {
    const exact = route({ remote_jid: "muted@c.us", agent_id: "listener" });
    findRouteMock.mockImplementation((_b: string, j: string) => (j === "muted@c.us" ? exact : null));
    isIgnoredMock.mockImplementation((_b: string, j: string) => j === "muted@c.us");
    expect(resolveRoute("b", "muted@c.us")).toBeNull();
    // Sanity: findRoute must not even be consulted for ignored chats.
    expect(findRouteMock).not.toHaveBeenCalled();
  });

  it("returns null when the chat is ignored and only a catch-all would otherwise match", () => {
    const star = route({ remote_jid: "*", agent_id: "triage" });
    findRouteMock.mockImplementation((_b: string, j: string) => (j === "*" ? star : null));
    isIgnoredMock.mockImplementation((_b: string, j: string) => j === "muted@c.us");
    expect(resolveRoute("b", "muted@c.us")).toBeNull();
  });

  it("matches a single glob route where * spans any characters", () => {
    const glob = route({ remote_jid: "pet.*", agent_id: "pets" });
    findRouteMock.mockReturnValue(null);
    listRoutesMock.mockReturnValue([glob]);
    expect(resolveRoute("b", "pet.user_message")).toBe(glob);
    expect(resolveRoute("b", "pet.activity.idle")).toBe(glob);
    expect(resolveRoute("b", "github.push")).toBeNull();
  });

  it("matches a leading-glob route (*.message)", () => {
    const glob = route({ remote_jid: "*.message", agent_id: "messages" });
    findRouteMock.mockReturnValue(null);
    listRoutesMock.mockReturnValue([glob]);
    expect(resolveRoute("b", "github.message")).toBe(glob);
    expect(resolveRoute("b", "pet.message")).toBe(glob);
    expect(resolveRoute("b", "github.push")).toBeNull();
  });

  it("matches a comma list that mixes exact ids and globs", () => {
    const mixed = route({ remote_jid: "task_failed, pet.*", agent_id: "watcher" });
    findRouteMock.mockReturnValue(null);
    listRoutesMock.mockReturnValue([mixed]);
    expect(resolveRoute("b", "task_failed")).toBe(mixed);
    expect(resolveRoute("b", "pet.activity.idle")).toBe(mixed);
    expect(resolveRoute("b", "github.push")).toBeNull();
  });

  it("prefers an exact route over a matching glob", () => {
    const exact = route({ remote_jid: "pet.user_message", agent_id: "exact" });
    const glob = route({ remote_jid: "pet.*", agent_id: "glob" });
    findRouteMock.mockImplementation((_b: string, j: string) => (j === "pet.user_message" ? exact : null));
    listRoutesMock.mockReturnValue([glob]);
    expect(resolveRoute("b", "pet.user_message")).toBe(exact);
  });

  it("prefers the catch-all over a matching glob", () => {
    const star = route({ remote_jid: "*", agent_id: "fallback" });
    const glob = route({ remote_jid: "pet.*", agent_id: "glob" });
    findRouteMock.mockImplementation((_b: string, j: string) => (j === "*" ? star : null));
    listRoutesMock.mockReturnValue([glob]);
    expect(resolveRoute("b", "pet.user_message")).toBe(star);
  });

  it("treats regex metacharacters in a glob as literals", () => {
    const glob = route({ remote_jid: "a.b*", agent_id: "literal-dot" });
    findRouteMock.mockReturnValue(null);
    listRoutesMock.mockReturnValue([glob]);
    expect(resolveRoute("b", "a.b")).toBe(glob);
    expect(resolveRoute("b", "a.bc")).toBe(glob);
    expect(resolveRoute("b", "axb")).toBeNull();
  });

  it("resolves multiple matching globs to the first route in listRoutes order", () => {
    const first = route({ remote_jid: "pet.*", agent_id: "first" });
    const second = route({ remote_jid: "*.user_message", agent_id: "second" });
    findRouteMock.mockReturnValue(null);
    listRoutesMock.mockReturnValue([first, second]);
    expect(resolveRoute("b", "pet.user_message")).toBe(first);
  });

  it("ignores empty parts in a comma list", () => {
    const grouped = route({ remote_jid: ", pet.*, ,", agent_id: "pets" });
    findRouteMock.mockReturnValue(null);
    listRoutesMock.mockReturnValue([grouped]);
    expect(resolveRoute("b", "pet.user_message")).toBe(grouped);
    expect(resolveRoute("b", "")).toBeNull();
  });
});
