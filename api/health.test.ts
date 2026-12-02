import { afterEach, expect, it, vi } from "vitest";
import { fetchHealthDetails } from "./health";

afterEach(() => vi.unstubAllGlobals());

it("coalesces concurrent deep diagnostic requests", async () => {
  let respond!: (response: Response) => void;
  const fetch = vi.fn(() => new Promise<Response>((resolve) => { respond = resolve; }));
  vi.stubGlobal("fetch", fetch);

  const first = fetchHealthDetails();
  const second = fetchHealthDetails();
  expect(fetch).toHaveBeenCalledOnce();
  respond(new Response(JSON.stringify({
    status: "ok",
    agents: ["agent-a"],
    crypto: { source: "keychain" },
  }), { status: 200, headers: { "content-type": "application/json" } }));

  await expect(Promise.all([first, second])).resolves.toEqual([
    { agents: ["agent-a"], crypto: { source: "keychain" }, build: undefined },
    { agents: ["agent-a"], crypto: { source: "keychain" }, build: undefined },
  ]);
  expect(fetch).toHaveBeenCalledWith("/api/v1/health", expect.objectContaining({ cache: "no-store" }));
  expect(fetch).toHaveBeenCalledOnce();
});

it("parses the running and installed build identity", async () => {
  vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({
    status: "ok",
    agents: ["agent-a"],
    crypto: { source: "keychain" },
    build_id: "build-running",
    commit: "abc1234",
    installed_at: "2026-12-02T06:37:51+01:00",
    process_started_at: "2026-12-02T20:00:00.000Z",
    installed_build_id: "build-newer",
  }), { status: 200, headers: { "content-type": "application/json" } })));

  const details = await fetchHealthDetails();
  expect(details.build).toEqual({
    build_id: "build-running",
    commit: "abc1234",
    installed_at: "2026-12-02T06:37:51+01:00",
    process_started_at: "2026-12-02T20:00:00.000Z",
    installed_build_id: "build-newer",
  });
});

it("accepts null build fields for installs that cannot report them", async () => {
  vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({
    status: "ok",
    agents: [],
    crypto: { source: "keyfile" },
    build_id: null,
    commit: null,
    installed_at: null,
    process_started_at: null,
    installed_build_id: null,
  }), { status: 200, headers: { "content-type": "application/json" } })));

  const details = await fetchHealthDetails();
  expect(details.build).toEqual({
    build_id: null,
    commit: null,
    installed_at: null,
    process_started_at: null,
    installed_build_id: null,
  });
});

it("rejects a build identity with a non-string field", async () => {
  vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({
    status: "ok",
    agents: ["agent-a"],
    crypto: { source: "keychain" },
    build_id: 42,
  }), { status: 200, headers: { "content-type": "application/json" } })));

  await expect(fetchHealthDetails()).rejects.toThrow("Runtime diagnostics response was invalid");
});
