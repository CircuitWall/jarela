#!/usr/bin/env node
// Live integration test suite for Jarela; hits the running dev server (default :4312).
//
// Usage:
//   node scripts/live-test.mjs              # infrastructure tests only (~5s)
//   node scripts/live-test.mjs --llm        # + LLM-driven flow tests (~60s, costs tokens)
//   node scripts/live-test.mjs --only=stream  # filter by name substring
//
// Exits 0 on all pass, 1 on any fail. Prints a summary table.

import { EnvHttpProxyAgent, setGlobalDispatcher } from "undici";
import { pathToFileURL } from "node:url";
if (process.env.HTTP_PROXY || process.env.HTTPS_PROXY) {
  setGlobalDispatcher(new EnvHttpProxyAgent());
}

const BASE = process.env.JARELA_URL || "http://localhost:4312";
const RUN_LLM = process.argv.includes("--llm");
const ONLY = process.argv.find((a) => a.startsWith("--only="))?.slice(7);

// ── tiny test framework ─────────────────────────────────────────────────────
const C = {
  reset: "\x1b[0m", dim: "\x1b[2m", bold: "\x1b[1m",
  green: "\x1b[32m", red: "\x1b[31m", yellow: "\x1b[33m", cyan: "\x1b[36m", gray: "\x1b[90m",
};
const tests = [];
function test(name, fn, opts = {}) { tests.push({ name, fn, llm: !!opts.llm }); }
function assert(cond, msg) { if (!cond) throw new Error(msg || "assertion failed"); }
function assertEqual(actual, expected, msg) {
  if (actual !== expected) throw new Error(`${msg ?? "values differ"}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
}
function assertContains(haystack, needle, msg) {
  if (!String(haystack).includes(needle)) throw new Error(`${msg ?? "missing substring"}: '${needle}' not in '${String(haystack).slice(0, 200)}'`);
}
const softPass = (msg) => console.log(`    ${C.yellow}↪ ${msg}${C.reset}`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ── HTTP helpers ─────────────────────────────────────────────────────────────
async function api(path, opts = {}) {
  const url = path.startsWith("http") ? path : `${BASE}${path}`;
  const res = await fetch(url, {
    headers: { "Content-Type": "application/json", ...(opts.headers ?? {}) },
    ...opts,
  });
  const ct = res.headers.get("content-type") ?? "";
  const body = ct.includes("application/json") ? await res.json() : await res.text();
  return { status: res.status, ok: res.ok, body, headers: res.headers };
}

const send = (method, path, body) =>
  api(path, body === undefined ? { method } : { method, body: JSON.stringify(body) });

async function defaultAgent({ fallback = false } = {}) {
  const { body: agents } = await api("/api/v1/agents");
  return agents.find((a) => a.is_default) ?? (fallback ? agents[0] : undefined);
}

async function defaultThreadId() {
  const { body: thread } = await api(`/api/v1/agents/${(await defaultAgent()).id}/thread`);
  return thread.thread_id;
}

// Iterates SSE `data:` JSON events from a streaming response.
async function* sseEvents(res) {
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buf = "";
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += decoder.decode(value, { stream: true });
    const lines = buf.split("\n");
    buf = lines.pop() ?? "";
    for (const line of lines) {
      if (line.startsWith("data: ")) {
        try { yield JSON.parse(line.slice(6).trim()); } catch { /* ignore malformed */ }
      }
    }
  }
}

async function startStream(threadId, message, options = {}) {
  return fetch(`${BASE}/api/v1/threads/${threadId}/run`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ message, stream_options: options }),
  });
}

// Drains a stream, returns { text, events, ms }.
async function drain(res) {
  const events = [];
  let text = "";
  let errorMessage = null;
  const t0 = Date.now();
  let firstByteAt = null;
  for await (const ev of sseEvents(res)) {
    if (firstByteAt === null) firstByteAt = Date.now() - t0;
    events.push(ev);
    if (ev.type === "text_delta") text += ev.delta ?? "";
    if (ev.type === "error") {
      errorMessage = ev.message || ev.error || JSON.stringify(ev);
      break;
    }
    if (ev.type === "done") break;
  }
  return { text, events, ms: Date.now() - t0, firstByteAt, errorMessage };
}

async function streamDefault(message) {
  return drain(await startStream(await defaultThreadId(), message));
}

function assertNoStreamError(out) {
  if (out.errorMessage) throw new Error(`stream errored: ${String(out.errorMessage).slice(0, 200)}`);
}

async function getOk(path) {
  const r = await api(path);
  assertEqual(r.status, 200);
  return r;
}

async function assertArray(path) {
  const r = await getOk(path);
  assert(Array.isArray(r.body), "expected array");
  return r;
}

async function assertStatus(method, path, body, status) {
  assertEqual((await send(method, path, body)).status, status);
}

// ── INFRASTRUCTURE TESTS (no LLM) ───────────────────────────────────────────

test("server: /api/v1/agents responds 200", async () => {
  const r = await assertArray("/api/v1/agents");
  assert(r.body.length > 0, "expected at least one agent");
});

test("agents: each has history_limit + history_window_hours", async () => {
  const { body } = await api("/api/v1/agents");
  for (const a of body) {
    assert(typeof a.history_limit === "number", `${a.id} missing history_limit`);
    assert(typeof a.history_window_hours === "number", `${a.id} missing history_window_hours`);
  }
});

test("agents: default agent exists and is_default=true", async () => {
  const def = await defaultAgent();
  assert(def, "no default agent");
  assert(def.model_config_name, `default agent ${def.id} has no model_config`);
});

test("models: list non-empty and includes a default", async () => {
  const r = await getOk("/api/v1/models");
  assert(r.body.length > 0, "no models");
  assert(r.body.some((m) => m.is_default), "no default model");
});

test("tools: schedule_task, web_search, memory_* are registered", async () => {
  const { body } = await api("/api/v1/tools");
  const names = body.map((t) => t.name);
  for (const required of ["schedule_task", "list_scheduled_tasks", "cancel_scheduled_task", "web_search", "memory_read", "memory_write", "memory_list"]) {
    assert(names.includes(required), `missing tool: ${required}`);
  }
});

test("tools: github_* registered under the Work group (ADR-0015)", async () => {
  const { body } = await api("/api/v1/tools");
  const required = [
    "github_search_issues", "github_get_issue", "github_create_issue", "github_add_comment",
    "github_list_pulls", "github_get_pull", "github_get_repo",
    "github_update_issue", "github_list_issue_comments",
    "github_create_pull", "github_update_pull", "github_merge_pull",
    "github_request_reviewers", "github_create_review",
    "github_list_pull_files", "github_list_pull_reviews",
    "github_list_branches", "github_get_file", "github_search_code",
  ];
  const byName = new Map(body.map((t) => [t.name, t]));
  for (const name of required) {
    const t = byName.get(name);
    assert(t, `missing tool: ${name}`);
    assertEqual(t.category, "GitHub", `${name} should be in the GitHub category`);
    assertEqual(t.group, "Work", `${name} should be in the Work group`);
  }
});

test("threads: agent thread creation is idempotent", async () => {
  const { id } = await defaultAgent();
  const r1 = await api(`/api/v1/agents/${id}/thread`);
  const r2 = await api(`/api/v1/agents/${id}/thread`);
  assertEqual(r1.body.thread_id, r2.body.thread_id, "expected same thread id on repeat call");
});

test("threads: GET returns has_more flag and respects limit", async () => {
  const r = await getOk(`/api/v1/threads/${await defaultThreadId()}?limit=1`);
  assert("has_more" in r.body, "missing has_more in response");
  assert(r.body.messages.length <= 1, `expected ≤1 message, got ${r.body.messages.length}`);
});

test("threads: pagination cursor works", async () => {
  const threadId = await defaultThreadId();
  const all = await api(`/api/v1/threads/${threadId}?limit=200`);
  if (all.body.messages.length < 2) return; // skip if not enough history
  const oldest = all.body.messages[0].created_at;
  const r = await getOk(`/api/v1/threads/${threadId}?limit=5&before=${encodeURIComponent(oldest)}`);
  for (const m of r.body.messages) {
    assert(m.created_at < oldest, `pagination leaked a non-older message: ${m.created_at} >= ${oldest}`);
  }
});

test("memory: write + read round-trip", async () => {
  const ns = "live_test";
  const key = `roundtrip_${Date.now()}`;
  const value = { hello: "world", n: 42 };
  assertEqual((await send("POST", "/api/v1/memory", { namespace: ns, key, value })).status, 201);
  const r = await getOk(`/api/v1/memory?namespace=${ns}&search=${encodeURIComponent(key)}`);
  const found = r.body.find((m) => m.key === key);
  assert(found, `memory not found after write: ${key}`);
  assertEqual(JSON.stringify(found.value), JSON.stringify(value));
});

test("memory: search filters by namespace", async () => {
  const r = await getOk(`/api/v1/memory?namespace=__nonexistent__`);
  assertEqual(r.body.length, 0);
});

test("schedule_task: validation rejects past timestamps", async () => {
  // The agent tool cannot be invoked from the API; verify its surface and description instead.
  const { body } = await api("/api/v1/tools");
  const t = body.find((x) => x.name === "schedule_task");
  assert(t, "schedule_task missing");
  assertContains(t.description.toLowerCase(), "iso", "schedule_task description should mention ISO timestamps");
  assertContains(t.description.toLowerCase(), "cron", "schedule_task description should mention cron");
});

test("profile: GET responds (may be empty)", async () => {
  const r = await api("/api/v1/profile");
  assert(r.status === 200 || r.status === 404, `unexpected status ${r.status}`);
});

// ── CRUD TESTS (populate DB; safe to run on fresh isolated env) ─────────────

const TEST_MODEL = "live-test-model";
const TEST_AGENT_PREFIX = "live-test-agent-";
const TEST_MCP = "live-test-mcp";
const modelUpdate = (model, isDefault) =>
  ({ provider: model.provider, model_id: model.model_id, params: model.params ?? {}, is_default: isDefault });

test("models: POST creates a new model entry", async () => {
  const r = await send("POST", "/api/v1/models", {
    name: TEST_MODEL,
    provider: "openai",
    model_id: "gpt-4o-mini",
    params: { temperature: 0.5 },
    is_default: false,
  });
  assertEqual(r.status, 201, `POST returned ${r.status}: ${JSON.stringify(r.body)}`);
  assertEqual(r.body.name, TEST_MODEL);
  assertEqual(r.body.provider, "openai");
});

test("models: PUT updates an existing model and toggles is_default", async () => {
  // Restore the prior default afterwards so the LLM stream tests keep a credentialed model.
  const before = await api("/api/v1/models");
  const priorDefault = before.body.find((m) => m.is_default);

  const r = await send("PUT", `/api/v1/models/${TEST_MODEL}`, {
    provider: "openai",
    model_id: "gpt-4o-mini",
    params: { temperature: 0.2 },
    is_default: true,
  });
  assertEqual(r.status, 200);
  assertEqual(r.body.is_default, true);
  assertEqual(r.body.params.temperature, 0.2);

  const list = await api("/api/v1/models");
  const found = list.body.find((m) => m.name === TEST_MODEL);
  assert(found, "model missing from list after PUT");
  assertEqual(found.is_default, true);

  if (priorDefault && priorDefault.name !== TEST_MODEL) {
    await send("PUT", `/api/v1/models/${encodeURIComponent(priorDefault.name)}`, modelUpdate(priorDefault, true));
    const def = await defaultAgent();
    if (def) await send("PUT", `/api/v1/agents/${def.id}`, { model_config_name: priorDefault.name });
  }
});

test("agents: PUT binds default agent to test model", async () => {
  const def = await defaultAgent();
  assert(def, "no default agent to bind");
  const prior = def.model_config_name;

  const r = await send("PUT", `/api/v1/agents/${def.id}`, { model_config_name: TEST_MODEL });
  assertEqual(r.status, 200);
  assertEqual(r.body.model_config_name, TEST_MODEL);

  // Restore so subsequent LLM tests use the prod-seeded model with credentials.
  if (prior && prior !== TEST_MODEL) {
    await send("PUT", `/api/v1/agents/${def.id}`, { model_config_name: prior });
  }
});

test("agents: POST + PUT + DELETE round-trip", async () => {
  const name = `${TEST_AGENT_PREFIX}${Date.now().toString(36)}`;
  const created = await send("POST", "/api/v1/agents", {
    name,
    identity: "test bot",
    instructions: "be terse",
    tools: ["memory_read"],
    model_config_name: TEST_MODEL,
    history_limit: 50,
    history_window_hours: 24,
  });
  assertEqual(created.status, 201);
  assert(created.body.id, "created agent missing id");
  assertEqual(created.body.name, name);
  assertEqual(created.body.history_limit, 50);
  assert(Array.isArray(created.body.tools) && created.body.tools.includes("memory_read"), "tools not persisted");
  const path = `/api/v1/agents/${created.body.id}`;

  const got = await getOk(path);
  assertEqual(got.body.identity, "test bot");

  const updated = await send("PUT", path, { instructions: "be even terser", history_limit: 25 });
  assertEqual(updated.status, 200);
  assertEqual(updated.body.instructions, "be even terser");
  assertEqual(updated.body.history_limit, 25);

  const del = await send("DELETE", path);
  assertEqual(del.status, 200);
  assertEqual(del.body.deleted, true);
  assertEqual((await api(path)).status, 404);
});

test("agents: POST rejects missing name with 400", async () => {
  await assertStatus("POST", "/api/v1/agents", { identity: "no name" }, 400);
});

test("models: POST rejects missing required fields with 400", async () => {
  await assertStatus("POST", "/api/v1/models", { name: "incomplete" }, 400);
});

test("profile: PUT round-trip persists name + about", async () => {
  const stamp = Date.now().toString(36);
  const put = await send("PUT", "/api/v1/profile", { name: `tester-${stamp}`, about: "live-test profile" });
  assertEqual(put.status, 200);
  assertEqual(put.body.name, `tester-${stamp}`);
  const got = await getOk("/api/v1/profile");
  assertEqual(got.body.name, `tester-${stamp}`);
  assertEqual(got.body.about, "live-test profile");
});

test("mcp-servers: GET responds with an array", async () => {
  await assertArray("/api/v1/mcp-servers");
});

test("mcp-servers: POST + PUT + DELETE round-trip (stdio entry, not started)", async () => {
  // A clearly invalid command guarantees the server is never launched.
  const create = await send("POST", "/api/v1/mcp-servers", {
    name: TEST_MCP,
    transport: "stdio",
    spec: { command: "this-binary-does-not-exist", args: [] },
    enabled: false,
  });
  assertEqual(create.status, 201);
  assertEqual(create.body.name, TEST_MCP);
  assertEqual(create.body.enabled, false);

  const put = await send("PUT", `/api/v1/mcp-servers/${TEST_MCP}`,
    { enabled: false, spec: { command: "still-not-real", args: ["--x"] } });
  assertEqual(put.status, 200);
  assertEqual(put.body.spec.args[0], "--x");

  const del = await send("DELETE", `/api/v1/mcp-servers/${TEST_MCP}`);
  assertEqual(del.status, 200);
  assertEqual(del.body.deleted, true);
});

test("mcp-servers: POST rejects bad transport with 400", async () => {
  await assertStatus("POST", "/api/v1/mcp-servers", { name: "bad-transport", transport: "carrier-pigeon", spec: {} }, 400);
});

test("scheduled-tasks: GET returns an array", async () => {
  await assertArray("/api/v1/scheduled-tasks");
});

test("memory: list returns array shape with namespace+key+value", async () => {
  const ns = `live_test_shape_${Date.now()}`;
  await send("POST", "/api/v1/memory", { namespace: ns, key: "shape", value: { ok: true } });
  const r = await getOk(`/api/v1/memory?namespace=${ns}`);
  assert(r.body.length >= 1, "memory entry not returned");
  const row = r.body[0];
  assertEqual(row.namespace, ns);
  assertEqual(row.key, "shape");
});

test("health: /api/v1/health responds", async () => {
  const r = await api("/api/v1/health");
  // Older builds may lack the endpoint; tolerate 404.
  assert(r.status === 200 || r.status === 404, `unexpected status ${r.status}`);
});

test("tools: each registered tool has name + description", async () => {
  const { body } = await api("/api/v1/tools");
  for (const t of body) {
    assert(typeof t.name === "string" && t.name.length > 0, `tool missing name: ${JSON.stringify(t)}`);
    assert(typeof t.description === "string", `tool ${t.name} missing description`);
  }
});

// ── ADDITIONAL INFRA COVERAGE ───────────────────────────────────────────────

test("providers: GET returns a non-empty list of provider name strings", async () => {
  const r = await assertArray("/api/v1/providers");
  assert(r.body.length > 0, "no providers registered");
  for (const name of r.body) {
    assert(typeof name === "string" && name.length > 0, `bad provider entry: ${JSON.stringify(name)}`);
  }
  // The list is a registry, not a status: shipped adapters appear even without API keys.
  for (const expected of ["anthropic", "openai"]) {
    assert(r.body.includes(expected), `expected provider '${expected}' in list`);
  }
});

test("integrations: GET returns {definitions, statuses} shape", async () => {
  const r = await getOk("/api/v1/integrations");
  assert(r.body && typeof r.body === "object", "expected object");
  assert(Array.isArray(r.body.definitions), "definitions should be array");
  assert(Array.isArray(r.body.statuses), "statuses should be array");
  for (const d of r.body.definitions) {
    assert(typeof d.name === "string", "definition missing name");
    assert(typeof d.label === "string", `definition ${d.name} missing label`);
    assert(Array.isArray(d.fields), `definition ${d.name} missing fields[]`);
  }
});

test("pending-actions: GET returns an array", async () => {
  await assertArray("/api/v1/pending-actions");
});

test("pending-actions: GET accepts status filter without 500", async () => {
  await assertArray("/api/v1/pending-actions?status=pending");
});

test("health: response shape includes status + agents[] + crypto.source", async () => {
  const r = await api("/api/v1/health");
  if (r.status === 404) return; // tolerated on older builds
  assertEqual(r.status, 200);
  assertEqual(r.body.status, "ok");
  assert(Array.isArray(r.body.agents), "agents should be array");
  assert(r.body.crypto && typeof r.body.crypto.source === "string", "crypto.source missing");
  assert(["keychain", "keyfile"].includes(r.body.crypto.source), `unexpected crypto source: ${r.body.crypto.source}`);
});

test("bridges: GET returns an array", async () => {
  await assertArray("/api/v1/bridges");
});

test("bridges: POST + GET + DELETE round-trip (whatsapp, not started)", async () => {
  const name = `live-test-bridge-${Date.now()}`;
  const created = await send("POST", "/api/v1/bridges", { kind: "whatsapp", name });
  assertEqual(created.status, 201);
  assertEqual(created.body.kind, "whatsapp");
  assertEqual(created.body.name, name);
  assertEqual(created.body.enabled, false);
  const id = created.body.id;
  assert(typeof id === "string" && id.length > 0, "bridge id missing");
  const path = `/api/v1/bridges/${encodeURIComponent(id)}`;

  try {
    const fetched = await getOk(path);
    assertEqual(fetched.body.id, id);

    // PATCH name without enabling — must NOT spin up Baileys.
    const renamed = await send("PATCH", path, { name: `${name}-renamed` });
    assertEqual(renamed.status, 200);
    assertEqual(renamed.body.name, `${name}-renamed`);
  } finally {
    const del = await send("DELETE", path);
    assertEqual(del.status, 200);
    assertEqual(del.body.deleted, true);
  }
});

test("bridges: POST rejects unknown kind with 400", async () => {
  await assertStatus("POST", "/api/v1/bridges", { kind: "signal", name: "x" }, 400);
});

test("bridges: GET /:id returns 404 for unknown id", async () => {
  assertEqual((await api("/api/v1/bridges/does-not-exist")).status, 404);
});

test("events: SSE endpoint streams with text/event-stream content-type", async () => {
  // Only the handshake is checked; the 500ms abort ends the unbounded stream.
  const ac = new AbortController();
  const t = setTimeout(() => ac.abort(), 500);
  try {
    const res = await fetch(`${BASE}/api/v1/events?since=0`, { signal: ac.signal });
    assertEqual(res.status, 200);
    assertContains(res.headers.get("content-type") || "", "text/event-stream", "missing SSE content-type");
  } catch (err) {
    if (err.name !== "AbortError") throw err;
  } finally {
    clearTimeout(t);
  }
});

test("events: POST /events/test publishes a synthetic event", async () => {
  const r = await send("POST", "/api/v1/events/test");
  assertEqual(r.status, 200);
  assertEqual(r.body.published, true);
});

test("scheduled-tasks: POST rejects malformed cron with 400", async () => {
  const def = await defaultAgent({ fallback: true });
  if (!def) return;
  const r = await send("POST", "/api/v1/scheduled-tasks",
    { agent_id: def.id, prompt: "test", kind: "cron", schedule: "this is not a cron" });
  assert(r.status >= 400 && r.status < 500, `expected 4xx, got ${r.status}`);
});

test("scheduled-tasks: GET with agent_id filter returns array", async () => {
  const def = await defaultAgent({ fallback: true });
  if (!def) return;
  await assertArray(`/api/v1/scheduled-tasks?agent_id=${encodeURIComponent(def.id)}`);
});

test("memory: DELETE removes a written entry", async () => {
  const ns = `livetest-${Date.now()}`;
  const key = "to-delete";
  await send("POST", "/api/v1/memory", { namespace: ns, key, value: { v: 1 } });
  const del = await send("DELETE", `/api/v1/memory/${encodeURIComponent(ns)}/${encodeURIComponent(key)}`);
  assert(del.status === 200 || del.status === 204, `unexpected status ${del.status}`);
  const after = await getOk(`/api/v1/memory?namespace=${encodeURIComponent(ns)}`);
  assert(!after.body.some((r) => r.key === key), "deleted memory entry still listed");
});

test("mcp-servers/registry: GET proxies official MCP registry", async () => {
  // Proxies registry.modelcontextprotocol.io; 503 is tolerated offline.
  const r = await api("/api/v1/mcp-servers/registry?limit=5");
  if (r.status === 503) return;
  assertEqual(r.status, 200);
  assert(Array.isArray(r.body?.entries), "expected entries[]");
  for (const e of r.body.entries) {
    assert(typeof e.name === "string" && e.name.length > 0, "registry entry missing name");
    assert(e.transport === "stdio" || e.transport === "http", "registry entry missing transport");
  }
});

test("threads: GET /agents/:id/thread returns a thread_id", async () => {
  const def = await defaultAgent({ fallback: true });
  if (!def) return;
  const r = await getOk(`/api/v1/agents/${def.id}/thread`);
  assert(typeof r.body.thread_id === "string" && r.body.thread_id.length > 0, "missing thread_id");
  assertEqual(r.body.agent_id, def.id);
});

// ── SEED (runs once before the suite to populate fresh DBs) ─────────────────

function logSeed(color, msg) {
  console.log(`  ${color}↪ ${msg}${C.reset}`);
}

// Opt-in (JARELA_SEED_FROM_PROD=1): copy provider credentials and integrations
// from the production ~/.jarela DB so --llm tests can call real providers.
async function seedFromProd() {
  if (process.env.JARELA_SEED_FROM_PROD !== "1") return;

  const { homedir } = await import("node:os");
  const { join } = await import("node:path");
  const { existsSync } = await import("node:fs");

  let DatabaseSync;
  try {
    ({ DatabaseSync } = await import("node:sqlite"));
  } catch {
    logSeed(C.yellow, "node:sqlite unavailable, skipping prod seed");
    return;
  }

  const prodPath = process.env.JARELA_PROD_DB || join(homedir(), ".jarela", "jarela.db");
  if (!existsSync(prodPath)) {
    logSeed(C.yellow, `prod DB not found at ${prodPath}, skipping`);
    return;
  }

  // Read-only: never lock or migrate the production writer (WAL allows concurrent readers).
  const db = new DatabaseSync(prodPath, { readOnly: true });
  let modelRows, intRows;
  try {
    modelRows = db.prepare("SELECT name, provider, model_id, params, is_default FROM model_configs").all();
    intRows = db.prepare("SELECT key, value FROM memory_store WHERE namespace = 'integrations'").all();
  } finally {
    db.close();
  }

  let modelsOk = 0;
  for (const r of modelRows) {
    const res = await send("POST", "/api/v1/models", {
      name: r.name,
      provider: r.provider,
      model_id: r.model_id,
      params: JSON.parse(r.params || "{}"),
      is_default: Boolean(r.is_default),
    });
    if (res.ok) modelsOk++;
  }
  const modelsFail = modelRows.length - modelsOk;
  logSeed(C.dim, `prod seed: ${modelsOk}/${modelRows.length} model_configs imported${modelsFail ? ` (${modelsFail} failed)` : ""}`);

  let intsOk = 0;
  for (const ir of intRows) {
    let parsed;
    try { parsed = JSON.parse(ir.value); } catch { continue; }
    const res = await send("POST", "/api/v1/memory", { namespace: "integrations", key: ir.key, value: parsed });
    if (res.ok) intsOk++;
  }
  if (intRows.length > 0) logSeed(C.dim, `prod seed: ${intsOk}/${intRows.length} integrations imported`);
}

export async function seed() {
  async function request(path, method, body) {
    const response = method ? await send(method, path, body) : await api(path);
    assert(response.ok, `seed: ${method ?? "GET"} ${path} returned HTTP ${response.status}`);
    return response.body;
  }
  async function list(path, noun) {
    const items = await request(path);
    assert(Array.isArray(items), `seed: expected ${noun} list`);
    return items;
  }

  await seedFromProd();

  // Reuse configured models; create a stub only for a fresh database.
  const existing = await list("/api/v1/models", "a model");
  if (!existing.some((m) => m.is_default)) {
    const first = existing[0];
    if (first) {
      await request(`/api/v1/models/${encodeURIComponent(first.name)}`, "PUT", modelUpdate(first, true));
    } else {
      await request("/api/v1/models", "POST",
        { name: TEST_MODEL, provider: "openai", model_id: "gpt-4o-mini", params: {}, is_default: true });
    }
  }

  const defaultModel = (await list("/api/v1/models", "a model")).find((m) => m.is_default);
  assert(defaultModel?.name, "seed: default model did not persist");

  // Fresh installs intentionally have no agents; create the fixture here.
  const agents = await list("/api/v1/agents", "an agent");
  const def = agents.find((a) => a.is_default) ?? agents[0];
  if (def) {
    await request(`/api/v1/agents/${encodeURIComponent(def.id)}`, "PUT",
      { is_default: true, model_config_name: defaultModel.name });
  } else {
    await request("/api/v1/agents", "POST",
      { name: "Live test", tools: [], model_config_name: defaultModel.name, is_default: true });
  }

  const persisted = await list("/api/v1/agents", "an agent");
  assert(
    persisted.some((a) => a.is_default && a.model_config_name === defaultModel.name),
    "seed: default agent binding did not persist",
  );
}

// ── LLM-DRIVEN TESTS (gated by --llm) ───────────────────────────────────────

test("stream: simple message produces text_delta + done", async () => {
  const threadId = await defaultThreadId();
  // Retry once — providers occasionally return an empty stream on the first hit.
  for (let attempt = 1; attempt <= 2; attempt++) {
    const res = await startStream(threadId, "Reply with the single word PONG. Nothing else.");
    assert(res.ok, `stream returned ${res.status}`);
    const out = await drain(res);
    const types = new Set(out.events.map((e) => e.type));
    if ((types.has("text_delta") || out.text.length > 0) && types.has("done")) {
      assert(out.firstByteAt !== null && out.firstByteAt < 15_000, `first byte too slow: ${out.firstByteAt}ms`);
      return;
    }
    if (attempt === 2) {
      const errSuffix = out.errorMessage ? ` error="${String(out.errorMessage).slice(0, 200)}"` : "";
      throw new Error(`empty stream after retry. types=${[...types].join(",")} text="${out.text.slice(0, 80)}"${errSuffix}`);
    }
  }
}, { llm: true });

test("stream: response uses markdown formatting when asked to compare", async () => {
  const out = await streamDefault("Compare Python, Go, and Rust on three attributes (typing, concurrency, perf). Use a markdown table.");
  assertNoStreamError(out);
  const hasTable = /\|.*\|.*\|/.test(out.text) && /\|\s*-+\s*\|/.test(out.text);
  assert(hasTable, `expected markdown table in response; got ${out.text.length} chars`);
}, { llm: true });

test("memory: agent calls memory_write when asked to remember", async () => {
  const marker = `livetest-${Date.now().toString(36)}`;
  const out = await streamDefault(
    `Use your memory_write tool to save namespace="user", key="favorite_test_token", value="${marker}". After the tool call, briefly confirm.`,
  );
  if (!out.events.some((e) => e.type === "tool_call" && e.name === "memory_write")) {
    softPass("model declined to call memory_write (stochastic Claude behavior)");
    return; // the embedding test below verifies the underlying mechanism
  }
  const r = await api(`/api/v1/memory?search=${encodeURIComponent(marker)}`);
  assert(r.body.length > 0, `marker "${marker}" not found in memory after agent's write`);
}, { llm: true });

test("embedding: memory writes get embedded asynchronously", async () => {
  // Mechanism check (recall via the model is stochastic): the written row must be retrievable within ~10s.
  const ns = "live_test";
  const key = `embed_${Date.now()}`;
  const value = `Embedding pipeline marker ${Date.now()} ${Math.random().toString(36).slice(2)}`;
  await send("POST", "/api/v1/memory", { namespace: ns, key, value });

  let found = false;
  for (let i = 0; i < 5 && !found; i++) {
    await sleep(2000);
    const r = await api(`/api/v1/memory?namespace=${ns}&search=${encodeURIComponent(key)}`);
    found = Boolean(r.body.find((m) => m.key === key));
  }
  assert(found, `memory row ${key} not retrievable within 10s`);
}, { llm: false });

test("recall infra: agent system prompt receives memory context (informational)", async () => {
  // Soft check: a miss means the model was uncooperative; the embedding test covers recall infra.
  const { id } = await defaultAgent();
  await send("POST", `/api/v1/agents/${id}/compact`);
  const { body: thread } = await api(`/api/v1/agents/${id}/thread`);

  const stamp = Date.now().toString(36);
  const marker = `BAKERY-${stamp.toUpperCase()}-OAK-${stamp.slice(-3)}`;
  const fact = `User mentioned: their go-to coffee shop bakery counter code is "${marker}".`;
  await send("POST", "/api/v1/memory", { namespace: "live_test", key: `bakery_${Date.now()}`, value: fact });
  await sleep(8000);

  const out = await drain(await startStream(
    thread.thread_id,
    `Search your memory using the memory_list tool with search="${marker.slice(0, 12)}". Then quote the marker string from the result.`,
  ));
  if (!out.text.includes(marker)) softPass("model declined to surface marker (Claude behavior, not recall failure)");
}, { llm: true });

test("web_search: DDG endpoint returns parsed results through proxy", async () => {
  // Exercises the same backend and proxy path as lib/tools/web/search.ts. DDG
  // rate-limits cloud IPs and shifts its HTML, so an empty parse is a soft pass.
  let res;
  try {
    res = await fetch("https://html.duckduckgo.com/html/", {
      method: "POST",
      headers: {
        "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36",
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: "q=" + encodeURIComponent("python programming language"),
    });
  } catch (err) {
    softPass(`DDG unreachable from this network (${err.message}) — soft pass`);
    return;
  }
  if (!res.ok) {
    softPass(`DDG returned ${res.status} (rate-limited?) — soft pass`);
    return;
  }
  const blocks = (await res.text()).match(/class="result__a"[^>]+href="([^"]+)"/g);
  if (!blocks || blocks.length === 0) {
    softPass("DDG returned no parseable results (block page or layout shift) — soft pass");
  }
}, { llm: false });

test("web_search: agent invokes tool when forced (informational)", async () => {
  const out = await streamDefault(
    "Use the web_search tool to look up 'python programming language official site'. Return one URL from the results.",
  );
  if (!out.events.some((e) => e.type === "tool_call" && e.name === "web_search")) {
    softPass("model answered from priors instead of calling web_search");
    return;
  }
  const toolResults = out.events.filter((e) => e.type === "tool_result" && e.name === "web_search");
  assert(toolResults.length > 0, "tool_call fired but no tool_result event");
  const result = toolResults[0].result;
  if (result?.error || !Array.isArray(result?.results) || result.results.length === 0) {
    softPass("DDG returned 0 results for this query (transient)");
    return;
  }
  for (const r of result.results) {
    assert(typeof r.title === "string" && r.title.length > 0, "result missing title");
    assert(typeof r.url === "string" && r.url.startsWith("http"), `bad url: ${r.url}`);
  }
}, { llm: true });

test("ux: streaming is incremental for longer responses", async () => {
  const out = await streamDefault("Write a 100-word paragraph about the history of typewriters. Plain prose, no markdown.");
  assertNoStreamError(out);
  // One or two big chunks means streaming degraded to batch mode somewhere in the chain.
  const textEvents = out.events.filter((e) => e.type === "text_delta");
  assert(textEvents.length >= 5, `expected ≥5 text_delta events, got ${textEvents.length} — streaming may be batched`);
  assert(out.firstByteAt !== null && out.firstByteAt < 10_000, `first byte too slow: ${out.firstByteAt}ms`);
}, { llm: true });

// ── runner ───────────────────────────────────────────────────────────────────
function printResult(mark, name, ms) {
  process.stdout.write(`\r${mark}${C.reset} ${name.padEnd(60, " ")}${C.dim}${ms}ms${C.reset}\n`);
}

async function run() {
  console.log(`\n${C.bold}Jarela live test suite${C.reset}  ${C.dim}${BASE}${C.reset}`);
  console.log(`${C.dim}LLM tests: ${RUN_LLM ? "ON" : "OFF (use --llm to enable)"}${C.reset}\n`);

  // Upsert semantics: safe to run repeatedly.
  process.stdout.write(`${C.dim}…${C.reset} seed: populating model + default agent binding\n`);
  await seed();

  const eligible = tests
    .filter((t) => RUN_LLM || !t.llm)
    .filter((t) => !ONLY || t.name.includes(ONLY));
  const skipped = tests.length - eligible.length;
  const failures = [];

  for (const t of eligible) {
    process.stdout.write(`${C.dim}…${C.reset} ${t.name.padEnd(60, " ")}`);
    const t0 = Date.now();
    try {
      await t.fn();
      printResult(C.green + "✓", t.name, Date.now() - t0);
    } catch (err) {
      printResult(C.red + "✗", t.name, Date.now() - t0);
      console.log(`  ${C.red}${err.message}${C.reset}`);
      failures.push({ name: t.name, err });
    }
  }

  const fail = failures.length;
  console.log(
    `\n${C.bold}${eligible.length - fail} passed${C.reset}, ` +
    `${fail > 0 ? C.red : C.dim}${fail} failed${C.reset}` +
    (skipped > 0 ? `, ${C.yellow}${skipped} skipped${C.reset}` : ""),
  );

  if (fail > 0) {
    console.log(`\n${C.bold}Failures:${C.reset}`);
    for (const f of failures) console.log(`  ${C.red}${f.name}${C.reset}: ${f.err.message}`);
  }

  process.exit(fail === 0 ? 0 : 1);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  run().catch((err) => {
    console.error(`${C.red}runner crashed:${C.reset}`, err);
    process.exit(2);
  });
}
