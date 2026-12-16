/**
 * Regenerates the wire fixtures used by the Swift tests in
 * mobile/JarelaKit/Tests/JarelaKitTests/Fixtures.
 *
 * Every fixture is the byte output of a REAL route handler (or of proxy.ts)
 * running against a temporary database, not a hand-written payload. The Swift
 * client is tested against what the server actually sends. Re-run this after
 * any change to the routes the iOS client consumes (ADR-0154):
 *
 *   npx vitest run --config mobile/scripts/vitest.capture.config.mts
 *
 * This file is outside the main vitest `include` globs, so CI never runs it.
 */
import { describe, expect, it, vi } from "vitest";
import { randomBytes } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { NextRequest } from "next/server";

const lock = vi.hoisted(() => ({ master: false, screen: false }));
vi.mock("@/lib/scheduler", () => ({ startScheduler: () => {} }));
vi.mock("@/lib/bridges/runtime", async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  startAllBridges: async () => {},
}));
vi.mock("@/lib/crypto/master-key", async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  isMasterKeyLocked: () => lock.master,
}));
vi.mock("@/lib/security/screen-lock", async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  isScreenLocked: () => lock.screen,
}));

// Give the temporary data directory its own key file so the run never reads or creates the
// developer's real OS keychain entry (initMasterKey prefers `.secret-key` over the keychain).
writeFileSync(path.join(process.env.JARELA_DB_DIR!, ".secret-key"), randomBytes(32), { mode: 0o600 });

const FIXTURES = path.resolve(import.meta.dirname, "../JarelaKit/Tests/JarelaKitTests/Fixtures");
mkdirSync(FIXTURES, { recursive: true });

const { proxy } = await import("@/proxy");
const { upsertAgentConfig } = await import("@/lib/stores/agent-configs");
const { addToWhitelist } = await import("@/lib/stores/access");
const { createThread, addMessage } = await import("@/lib/stores/threads");
const { createPendingAction } = await import("@/lib/stores/pending-actions");
const { publish } = await import("@/lib/notifications/bus");
const { startRun, broadcast, finishRun } = await import("@/lib/agents/run-registry");
const agentsRoute = await import("@/app/api/v1/agents/route");
const threadsRoute = await import("@/app/api/v1/threads/route");
const threadRoute = await import("@/app/api/v1/threads/[thread_id]/route");
const runRoute = await import("@/app/api/v1/threads/[thread_id]/run/route");
const eventsRoute = await import("@/app/api/v1/events/route");
const pendingRoute = await import("@/app/api/v1/pending-actions/route");
const approveRoute = await import("@/app/api/v1/pending-actions/[id]/approve/route");
const denyRoute = await import("@/app/api/v1/pending-actions/[id]/deny/route");
const stateRoute = await import("@/app/api/v1/security/state/route");
const verifyPinRoute = await import("@/app/api/v1/security/verify-pin/route");
const livenessRoute = await import("@/app/api/v1/health/liveness/route");

const decoder = new TextDecoder();
const req = (url: string, init?: ConstructorParameters<typeof NextRequest>[1]) =>
  new NextRequest(`http://localhost${url}`, init);
const json = (body: unknown) => ({
  method: "POST",
  body: JSON.stringify(body),
  headers: { "content-type": "application/json", host: "localhost" },
});

async function saveRest(name: string, res: Response) {
  const text = await res.text();
  const contentType = res.headers.get("content-type") ?? "";
  const body = contentType.includes("json") && text ? JSON.parse(text) : text;
  writeFileSync(
    path.join(FIXTURES, `${name}.json`),
    JSON.stringify({ status: res.status, content_type: contentType, body }, null, 2) + "\n",
  );
}

const saveSse = (name: string, wire: string) => writeFileSync(path.join(FIXTURES, `${name}.sse`), wire);

/** Reads one chunk; the server enqueues each SSE frame as its own chunk. */
async function readChunk(reader: ReadableStreamDefaultReader<Uint8Array>) {
  const { value, done } = await reader.read();
  return done ? "" : decoder.decode(value);
}

const RUN_ID = "11111111-1111-4111-8111-111111111111";
const doneData = {
  message_id: "llm-thread-1700000000000",
  usage: { input_tokens: 1204, output_tokens: 87, cache_creation_input_tokens: 0, cache_read_input_tokens: 900, source: "provider" },
  provider: "anthropic",
  model_id: "claude-sonnet",
  model_config_name: "main",
  route_decision: null,
};

function runGet(threadId: string, cursor?: string, query = "") {
  return runRoute.GET(
    req(`/api/v1/threads/${threadId}/run${query}`, { headers: cursor ? { "Last-Event-ID": cursor } : {} }),
    { params: Promise.resolve({ thread_id: threadId }) },
  );
}

function newRun(threadId: string) {
  const run = startRun(threadId, "assistant");
  run.id = RUN_ID; // deterministic event ids: <RUN_ID>:<n>
  return run;
}

function scriptTurn(run: ReturnType<typeof startRun>) {
  broadcast(run, { type: "status", data: { phase: "thinking", label: "Thinking…" } });
  broadcast(run, { type: "thinking_delta", data: { delta: "The user wants the weather. " } });
  broadcast(run, { type: "text_delta", data: { delta: "Let me check" } });
  broadcast(run, { type: "tool_call", data: { id: "toolu_01", name: "web_search", arguments: { query: "weather Stockholm" } } });
  broadcast(run, { type: "tool_progress", data: { id: "toolu_01", name: "web_search", text: "Searching 3 sources" } });
  broadcast(run, { type: "tool_result", data: { id: "toolu_01", name: "web_search", result: { hits: 3, top: "SMHI" }, status: "success" } });
  broadcast(run, { type: "text_delta", data: { delta: ". It is 4°C and cloudy.\nMultiline: line two." } });
  broadcast(run, { type: "done", data: doneData });
}

describe("capture iOS client fixtures from the real handlers", () => {
  upsertAgentConfig({ id: "assistant", name: "Assistant", icon: "🤖", identity: "You help.", instructions: "Be brief.", tools: [], is_default: true });
  upsertAgentConfig({ id: "researcher", name: "Researcher", icon: null, identity: "You research.", instructions: "Cite.", tools: ["web_search"] });

  it("run streams", async () => {
    const run = newRun("thread-normal");
    scriptTurn(run);
    finishRun(run, "done");
    saveSse("run-normal", await (await runGet("thread-normal")).text());
    // Resume after event 4 (the tool_call): only events 5..8 are replayed.
    saveSse("run-resume-after-4", await (await runGet("thread-normal", `${RUN_ID}:4`)).text());
    // show_tools=false / show_thinking=false filter, ids stay aligned with the unfiltered stream.
    saveSse("run-filtered", await (await runGet("thread-normal", undefined, "?show_tools=false&show_thinking=false")).text());

    const live = newRun("thread-snapshot");
    broadcast(live, { type: "text_delta", data: { delta: "Do not duplicate." } });
    broadcast(live, { type: "tool_call", data: { id: "toolu_02", name: "file_read", arguments: { path: "/tmp/a" } } });
    broadcast(live, { type: "tool_result", data: { id: "toolu_02", name: "file_read", result: "contents", status: "success" } });
    const reader = (await runGet("thread-snapshot", "older-run:1")).body!.getReader();
    let wire = await readChunk(reader);
    broadcast(live, { type: "text_delta", data: { delta: " Still running." } });
    wire += await readChunk(reader);
    broadcast(live, { type: "done", data: doneData });
    wire += await readChunk(reader);
    finishRun(live, "done");
    await reader.cancel();
    expect(wire).toContain('"type":"stream_snapshot"');
    saveSse("run-snapshot-live", wire);

    const evicted = newRun("thread-evicted");
    broadcast(evicted, { type: "text_delta", data: { delta: "Earlier text." } });
    evicted.events.shift();
    broadcast(evicted, { type: "text_delta", data: { delta: " Later text." } });
    broadcast(evicted, { type: "tool_call", data: { id: "toolu_03", name: "file_write", arguments: {} } });
    broadcast(evicted, { type: "error", data: { code: "run_idle_timeout", message: "Run timed out." } });
    broadcast(evicted, { type: "done", data: {} });
    finishRun(evicted, "error");
    saveSse("run-snapshot-completed-error", await (await runGet("thread-evicted")).text());

    const failing = newRun("thread-error");
    broadcast(failing, { type: "text_delta", data: { delta: "Partial answer" } });
    broadcast(failing, { type: "error", data: { code: "auth_failed", message: "The provider rejected the API key.", credential_id: "cred-1", provider: "anthropic" } });
    broadcast(failing, { type: "done", data: {} });
    finishRun(failing, "error");
    saveSse("run-error", await (await runGet("thread-error")).text());

    saveSse("run-none", await (await runGet("thread-without-run")).text());
  });

  it("events stream", async () => {
    publish({ type: "run_completed", thread_id: "t-1", agent_id: "assistant", status: "done", preview: "It is 4°C and cloudy.", ts: 1_700_000_000_001 });
    publish({ type: "run_completed", thread_id: "t-2", agent_id: "researcher", status: "error", preview: "", ts: 1_700_000_000_002 });
    publish({ type: "task_completed", task_id: "task-1", agent_id: "assistant", prompt: "Daily digest", thread_id: "t-1", status: "done", preview: "Digest ready", ts: 1_700_000_000_003 });
    publish({ type: "bridge_message_received", bridge_id: "wa-1", remote_jid: "4670000000@s.whatsapp.net", push_name: "Anna", is_group: false, thread_id: "t-1", agent_id: "assistant", preview: "On my way", ts: 1_700_000_000_004 });
    publish({ type: "thread_message_added", thread_id: "t-1", agent_id: "assistant", source: "page_capture", ts: 1_700_000_000_005 });
    publish({ type: "health_alert", probe: "atlassian", label: "Atlassian (Jira + Confluence)", category: "integration", status: "auth_failed", error: "token expired", ts: 1_700_000_000_006 });
    const reader = (await eventsRoute.GET(req("/api/v1/events?since=0"))).body!.getReader();
    let wire = "";
    while (!wire.includes('"type":"activity_update"')) wire += await readChunk(reader);
    await reader.cancel();
    saveSse("events", wire);
    const resumed = (await eventsRoute.GET(req("/api/v1/events?since=1700000000004"))).body!.getReader();
    let after = "";
    while (!after.includes('"type":"activity_update"')) after += await readChunk(resumed);
    await resumed.cancel();
    saveSse("events-since-4", after);
  });

  it("REST bodies", async () => {
    await saveRest("agents-list", agentsRoute.GET());
    await saveRest("liveness", await livenessRoute.GET());
    const created = await threadsRoute.POST(req("/api/v1/threads", json({ agent_id: "assistant" })));
    expect(created.status).toBe(201);
    await saveRest("thread-create", created.clone());
    const thread = await created.json();
    await saveRest("thread-create-unknown-agent", await threadsRoute.POST(req("/api/v1/threads", json({ agent_id: "nope" }))));
    createThread("researcher");
    await saveRest("threads-list", threadsRoute.GET(req("/api/v1/threads?limit=50&offset=0")));

    addMessage(thread.thread_id, "user", "What is the weather?");
    addMessage(thread.thread_id, "assistant", "It is 4°C and cloudy.", [
      { id: "toolu_01", phase: "call", name: "web_search", payload: { query: "weather Stockholm" } },
      { id: "toolu_01", phase: "result", name: "web_search", payload: { hits: 3 } },
    ]);
    addMessage(thread.thread_id, "assistant", "The run failed.", null, "run_error", { kind: "run_error", code: "no_model" }, "failed", "No model is configured for this agent.");
    const params = { params: Promise.resolve({ thread_id: thread.thread_id }) };
    await saveRest("thread-detail", await threadRoute.GET(req(`/api/v1/threads/${thread.thread_id}?limit=50`), params));
    await saveRest("thread-not-found", await threadRoute.GET(req("/api/v1/threads/missing"), { params: Promise.resolve({ thread_id: "missing" }) }));

    // Run control on a thread with no active run.
    const p2 = { params: Promise.resolve({ thread_id: thread.thread_id }) };
    await saveRest("abort-no-run", await runRoute.DELETE(req("/x", { method: "DELETE" }), p2));
    await saveRest("steer-no-run", await runRoute.PATCH(
      req("/x", { method: "PATCH", body: JSON.stringify({ message: "actually, Celsius", request_id: "6f1c2f0e-8a4b-4c55-9d3e-0b2a7a1d9e10" }), headers: { "content-type": "application/json" } }), p2));
    await saveRest("submit-unknown-thread", await runRoute.POST(req("/x", json({ message: "hi" })), { params: Promise.resolve({ thread_id: "missing" }) }));

    const live = newRun(thread.thread_id);
    await saveRest("steer-active-run", await runRoute.PATCH(
      req("/x", { method: "PATCH", body: JSON.stringify({ message: "actually, Celsius", request_id: "6f1c2f0e-8a4b-4c55-9d3e-0b2a7a1d9e11" }), headers: { "content-type": "application/json" } }), p2));
    await saveRest("abort-active-run", await runRoute.DELETE(req("/x", { method: "DELETE" }), p2));
    finishRun(live, "error");

    // A real submit: the agent has no model configured, so the turn fails during
    // preparation, which gives a genuine 202 body and a genuine failing stream.
    const submitted = await runRoute.POST(req("/x", json({ message: "Hello" })), p2);
    expect(submitted.status).toBe(202);
    await saveRest("submit-accepted", submitted);
    const failedWire = await (await runGet(thread.thread_id, undefined, "?await_continuation=true")).text();
    saveSse("run-real-no-model", failedWire);

    // Pending actions.
    const pending = createPendingAction({ agent_id: "assistant", kind: "update_agent", payload: { agent_id: "assistant", changes: { name: "Helper" } }, reason: "Rename the agent." });
    const exec = createPendingAction({ agent_id: "assistant", kind: "execute_skill", payload: { request_id: "r1", skill: "deploy" }, reason: "Run the deploy skill." });
    createPendingAction({ agent_id: "researcher", kind: "ask_choice", payload: { question: "Which source?", options: [{ id: "a", label: "A" }, { id: "b", label: "B" }] } });
    await saveRest("pending-actions", await pendingRoute.GET(req("/api/v1/pending-actions?status=pending")));
    const idParams = (id: string) => ({ params: Promise.resolve({ id }) });
    await saveRest("approve-loopback-only", await approveRoute.POST(
      req("/x", { method: "POST", headers: { host: "localhost", "tailscale-user-login": "me@example.com" } }), idParams(exec.id)));
    await saveRest("approve-not-found", await approveRoute.POST(req("/x", { method: "POST", headers: { host: "localhost" } }), idParams("missing")));
    await saveRest("deny-ok", await denyRoute.POST(req("/x", { method: "POST" }), idParams(pending.id)));
    await saveRest("deny-already-decided", await denyRoute.POST(req("/x", { method: "POST" }), idParams(pending.id)));

    // Security.
    await saveRest("security-state", await stateRoute.GET(req("/api/v1/security/state")));
    await saveRest("verify-pin-no-pin", await verifyPinRoute.POST(req("/api/v1/security/verify-pin", json({ pin: "123456" }))));
  });

  it("proxy refusals", async () => {
    addToWhitelist("me@example.com");
    const remote = (headers: Record<string, string>, method = "GET", path = "/api/v1/agents") =>
      proxy(new NextRequest(`https://mac.tail1234.ts.net${path}`, { method, headers: { host: "mac.tail1234.ts.net", ...headers } }));
    await saveRest("proxy-no-identity", await remote({}));
    await saveRest("proxy-not-whitelisted", await remote({ "tailscale-user-login": "stranger@example.com" }));
    expect((await remote({ "tailscale-user-login": "me@example.com" })).status).toBe(200);
    lock.master = true;
    await saveRest("proxy-master-key-locked", await remote({ "tailscale-user-login": "me@example.com" }));
    expect((await remote({ "tailscale-user-login": "me@example.com" }, "GET", "/api/v1/security/state")).status).toBe(200);
    lock.master = false;
    lock.screen = true;
    await saveRest("proxy-screen-locked", await remote({ "tailscale-user-login": "me@example.com" }, "POST", "/api/v1/threads"));
    lock.screen = false;
    // A native client sends neither Origin nor Sec-Fetch-Site on POST: the CSRF guard lets it through.
    expect((await remote({ "tailscale-user-login": "me@example.com" }, "POST", "/api/v1/threads")).status).toBe(200);
    await saveRest("proxy-cross-origin", await remote({ "tailscale-user-login": "me@example.com", origin: "https://evil.example", "sec-fetch-site": "cross-site" }, "POST", "/api/v1/threads"));
  });
});
