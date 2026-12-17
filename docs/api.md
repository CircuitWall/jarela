# HTTP API reference

For client-side React integration contracts, see
[docs/ui-hook-api.md](./ui-hook-api.md).
For response helpers, validation, compatibility, and transport exceptions, see
the [API design standard](./API_DESIGN_STANDARD.md).

This page lists every route that is part of Jarela's stable HTTP API. A route
is part of the app contract only if its source file carries a `@public` JSDoc
header. Routes marked `@public-internal` are the browser-extension surface:
they are stable for the paired extension, loopback-only, and may change with
the extension's protocol. Everything else under `app/api/v1/*` is UI-internal
and may change between minor versions. `npm run lint` runs
`scripts/check-api-docs.mjs`, which keeps these markers and this page aligned.

The contract follows the deprecation policy in
[CONTRIBUTING.md → Public API surface](https://github.com/CircuitWall/jarela/blob/main/CONTRIBUTING.md#public-api-surface):
deprecate in `0.X.0`, remove no earlier than `0.(X+1).0`.

> **Auth.** All routes require a same-origin request (or the loopback bypass
> for the bin/CLI). See `lib/auth/access.ts`. CORS is opened only on the
> page-capture endpoint, for the browser extension.
>
> **Schemas.** Request/response shapes are validated with `zod` at the route
> boundary. The schema location is given per-route below — link directly into
> the source for the authoritative shape.
>
> **Versioning.** All routes live under `/api/v1`. A v2 prefix would only
> appear on a major bump.

---

## Agent advertisements (Unreleased, UI-internal)

All `/api/v1/agent-advertisements` methods require unlocked loopback access and
return `Cache-Control: no-store`. Strict input schemas reject unknown fields;
request bodies are bounded to 16 KiB. See
`lib/agents/advertisement-contract.ts` and the owning route.

- `GET ?agent_id=<saved-id>` returns `{ policy, advertisement }`, checking
  current sources before exposing generated claims; omit the query for policy.
- `PUT { policy }` saves the full explicit generation policy, requiring an
  existing enabled named model if enabled. No provider fallback.
- `POST { agent_id, action }`, with `regenerate`, `disable` or `enable`,
  performs one operator control and returns current policy/state.

Policy: `{ enabled, model_config_name, max_calls_per_hour, max_input_chars,
max_output_tokens, timeout_ms }`. `max_calls_per_hour` is a per-agent rolling
budget. Advertisement state includes agent ID,
generation ID, source/policy fingerprints, enabled flag, timestamp, safe error
code, retry bookkeeping (`attempts`, nullable `next_retry_at` when a transient
fault will be retried), `pending|ready|failed|stale|disabled` status and
nullable generated data.
Generated data: `{ purpose, call_when, do_not_call_for, inputs, output, tools }`.
Descriptions are descriptive untrusted data, not execution authority.
Config saves use committed sources and never accept caller-supplied fingerprints
or generated claims. Generation is separate asynchronous work; a successful
policy/config response is not a claim that generation succeeded.

## Health

### `GET /api/v1/health`

Runtime readiness diagnostics. Returns
`{ status, agents, crypto, build_id, commit, installed_at, process_started_at, installed_build_id, db_path? }`.
The filesystem path is only included for loopback requests.

The build fields identify which build the server is executing.
`build_id`, `commit`, and `installed_at` describe the bundle this process
booted from (captured once at startup); `installed_build_id` is the bundle
currently on disk. Those four are `null` when unknown (for example a dev tree
with no `install.json`); `process_started_at` is always an ISO 8601 timestamp.
A `build_id` that differs from `installed_build_id`
means the running process predates the installed build and needs a restart;
the Web UI surfaces that mismatch as a banner.

- **Source:** [`app/api/v1/health/route.ts`](../app/api/v1/health/route.ts)
- **Used by:** browser extension heartbeat, external uptime monitors
- **Auth:** loopback or same-origin

### `GET /api/v1/health/liveness`

Fast process liveness probe. Returns `{ status: "ok", activity: { active_runs } }`
without opening SQLite or loading agent configuration. This endpoint confirms
the server process can answer requests; it does not claim that every
dependency is ready. The in-app status UI calls it before requesting readiness
diagnostics from `/api/v1/health` and also treats incoming active-run stream
events as evidence of a responsive server.

- **Source:** [`app/api/v1/health/liveness/route.ts`](../app/api/v1/health/liveness/route.ts)
- **Used by:** in-app server status and crypto fallback warning
- **Auth:** loopback or same-origin

---

## Threads

A thread is a single conversation; messages, tool calls, and run state all
live inside one.

### `GET /api/v1/threads`

List threads, newest first.

### `POST /api/v1/threads`

Create a thread bound to an agent.

- **Source:** [`app/api/v1/threads/route.ts`](../app/api/v1/threads/route.ts)
- **Body schema:** `{ agent_id: string, title?: string }`

### `GET /api/v1/threads/[thread_id]`

Read messages (paged or "after a marker") for one thread. `before`/`after`
are message `seq` values (the server-assigned monotonic order), not
timestamps — pass the `seq` of the oldest/newest message you already have.

Pass `view=metadata` to read only thread metadata, context boundaries, summaries,
and activity, without querying or serializing messages or their usage snapshots.
This response omits `messages` and `has_more`. The default `view=messages`
preserves the full paged response. Unknown views return HTTP 400.
Both views use `Cache-Control: no-store` so live state stays current.
Metadata includes `dreaming_enabled`, which tells the chat whether server-side
idle compaction owns the three-hour prompt for this agent (ADR-0135).

### `PATCH /api/v1/threads/[thread_id]/messages/[message_id]`

Set whether a message appears in the chat window without removing it from
model history. Body: `{ "hidden_from_chat": boolean }`. The message must
belong to the specified thread.

### `PATCH /api/v1/threads/[thread_id]`

Rename or rebind the thread to a different agent.

### `DELETE /api/v1/threads/[thread_id]`

Drop the thread, its messages, and its checkpoint state. Attachment and
generated files under `<dataDir>/files/` that no other message or memory entry
references are deleted immediately rather than waiting for the retention GC.

- **Source:** [`app/api/v1/threads/[thread_id]/route.ts`](../app/api/v1/threads/[thread_id]/route.ts)

### `POST /api/v1/threads/[thread_id]/run`

Submit a run. Returns `202 { accepted, thread_id, queue_position }` after the
user message and assistant draft are committed; output is streamed via the GET
on the same path. Current-turn media is checked at routing, preparation, and
the actual stream model. A failed check is reported in the SSE `error` event
with one of `media_model_incompatible`, `media_capability_unknown`, or
`media_unsupported_by_app`; the provider is never called and automatic routing
does not fall back to an unfiltered model.

### `GET /api/v1/threads/[thread_id]/run`

Subscribe to the in-flight run as a Server-Sent Events stream. Reconnects
resume using the browser's `Last-Event-ID` header and run-scoped SSE event IDs,
replaying only events after the last received event. A fresh subscription
without a cursor receives the bounded replay buffer, or a full-text snapshot
if earlier events have already been evicted. If the run changed or
the cursor fell outside the buffer, the stream sends a `stream_snapshot` with
the current full text, available buffered tool events and a recovery notice.
Clients replace their live buffers without marking the agent complete, then
continue listening with the snapshot's cursor. Earlier tool details may be
unavailable. Recovery never restarts actions. Completed runs also send their
terminal event after the snapshot.

### `PATCH /api/v1/threads/[thread_id]/run`

Steer the run that is already streaming (ADR-0080). Body:
`{ "message": "…", "request_id": "<UUID>" }`. `request_id` is optional for
older clients; clients should send a stable UUID per steering attempt so
network retries do not persist or deliver the same message twice. Reusing an
ID with different message text returns `409 { "steered": false,
"reason": "request_id_conflict" }`.

The message is queued and delivered before the agent's next model call,
alongside the tool results it should react to — the run is not aborted.
Returns `409 { "steered": false, "reason": "no_active_run" }` when no run is
active, in which case submit a normal `POST` instead.

### `DELETE /api/v1/threads/[thread_id]/run`

Abort the in-flight run. This is the only interrupt; typing mid-run steers.

- **Source:** [`app/api/v1/threads/[thread_id]/run/route.ts`](../app/api/v1/threads/[thread_id]/run/route.ts)
- **Stream chunk types:** `text`, `thinking`, `tool_call`, `tool_result`, `tool_progress` (zero or more per call, live status from a still-running tool — ADR-0073), `reset_text` (discard prior live text before an output-validator replacement retry), `usage`, `done` (see `lib/agents/base.ts` for the full union)

---

## Agents

### `GET /api/v1/agents`

List configured agents.

### `GET /api/v1/agents/recent-replies`

Return each agent's latest non-empty, completed assistant reply as
`{ agent_id, content }` entries. Agents without a completed reply are omitted.

### `POST /api/v1/agents`

Upsert an agent config. The full schema (identity, instructions, tools,
model_config_name, harness_id, delegation, etc.) lives in
[`lib/stores/agent-configs.ts`](../lib/stores/agent-configs.ts).
`warm_summary_limit` controls recent summarized context (default 50 messages;
0 disables warm summaries) independently from `history_limit`'s raw history
cap.
`usage_strategy` may be `cost_saving`, `balanced`, or `high_reasoning`; pass
`null` to inherit the global `JARELA_USAGE_STRATEGY` setting.
`usage_profile` accepts `home`, `work`, `dev`, or `custom` (Everything; the
default). Omission on update preserves the saved profile. This controls prompt
style, chat diagnostic presentation, and credential discovery, not permissions.
API updates only persist the profile: the agent editor separately submits its
style/citation defaults, which callers may also set explicitly.
Direct style fields are `adaptive_empathy` (warmth), `adaptive_expressiveness`,
`adaptive_verbosity` (response detail), and `adaptive_persona_strength`
(conversational-cue adaptation), each 0-100. `adaptive_persona_enabled` enables
these style targets; disabling it preserves their values and still applies the
profile's organization. Strength 0 disables cue-based adjustments.
`adaptive_mbti` is deprecated compatibility data: it is retained on existing
records but does not influence prompts or reset style sliders.

- **Source:** [`app/api/v1/agents/route.ts`](../app/api/v1/agents/route.ts)

### `GET / PATCH / DELETE /api/v1/agents/[id]`

Read, update, or delete one agent config.

- **Source:** [`app/api/v1/agents/[id]/route.ts`](../app/api/v1/agents/[id]/route.ts)

### `POST /api/v1/agents/[id]/duplicate`

Copy every setting of an agent into a new, non-default agent so a tuned setup
can be reused as a personal template. Optional body `{ "name": "…" }`; the
default name is `"<name> (copy)"`. Conversations are not copied. Returns
`201` with the new agent, `404` for an unknown agent, `400` for a blank name.

- **Source:** [`app/api/v1/agents/[id]/duplicate/route.ts`](../app/api/v1/agents/[id]/duplicate/route.ts)

---

## Credentials

Typed credential rows used by model configs, TTS, integrations, and bridges.
Secret params are write-only in responses: they are returned as `"***"`, and a
`PUT` that echoes `"***"` keeps the stored value.

### `GET /api/v1/credentials`

List credentials, optionally filtered by `?type=` (`model`, `tts`,
`integration`, `bridge`) or `?provider=`. Each row includes `type`, `provider`,
`auth_method`, `label`, `is_default`, masked `params`, and timestamps. Cached
for up to five seconds.

### `POST /api/v1/credentials`

Create a credential. Body:
`{ id?, type, provider, auth_method?: "api_key"|"oauth", label?, is_default?, params? }`.
Returns `201` with the masked row. By default the credential is probed
synchronously and a rejected secret rolls the row back with
`400 { error, code: "auth_failed" }`; pass `?force=1` to skip the probe.

### `PUT /api/v1/credentials/[id]`

Merge `params` into the stored credential; omitted fields stay unchanged and a
secret posted as `"***"` is kept. Also accepts `provider`, `auth_method`,
`label`, and `is_default`. Returns the masked row, `404` for an unknown id, or
`400 auth_failed` after the failed edit is rolled back. `?force=1` skips the
post-save probe.

### `DELETE /api/v1/credentials/[id]`

Delete a credential. Returns `{ deleted: true }`, `404` when missing, or `409
{ error, code: "in_use" }` while any model config or agent tool binding still
references it.

---

## Tools

### `GET /api/v1/tools`

Returns every tool in the agent's pool with `{ name, description, source,
category, capability, group, mcp_server, credentials_required, dependencies,
status, status_reason, permission, permission_reason, stats }`. Source is
`builtin | external | mcp`. Capability is `read | write | execute`.
`mcp_server` is populated for MCP-sourced tools so clients can render
`MCP -> server -> tools` permission hierarchies.

`dependencies` lists the probed state of code or binaries the tool needs
(ADR-0121). A tool whose required dependency is definitively missing carries
`permission: "unavailable"` with `permission_reason` `dependency_missing`
(Jarela can install it) or `dependency_manual` (the operator must), and is
never bound to a model. `unverified` never hides a tool.

Query parameters:

- `q` — optional case-insensitive search across name, description, category,
  capability, source, group, and MCP server.

- **Source:** [`app/api/v1/tools/route.ts`](../app/api/v1/tools/route.ts)
- **Agent equivalent:** `list_tools` tool — same data, callable from inside an agent run, with the same `query` search behavior.

### `GET /api/v1/dependencies?target=<kind>:<id>`

Read-only dependency plan for one enabling target. Targets are
`tool:<name>`, `integration:<id>`, `package:<id>`, `manifest:<name>`,
`mcp:<name>`, and `runtime:<npm-package>` (heavy on-demand runtimes such as
`@huggingface/transformers`, ADR-0122). Returns
`{ target, status, dependencies, missing, steps, manual }`
where `status` is `ready | unverified | install_required | manual`, and each
step carries the exact `command`, `cwd`, `publisher`, and `allowlisted`
decision. Unknown targets return `404`.

- **Source:** [`app/api/v1/dependencies/route.ts`](../app/api/v1/dependencies/route.ts)

### `POST /api/v1/dependencies/install`

Installs the missing dependencies of one target after an explicit request
(ADR-0121). Body: `{ "target": "<kind>:<id>" }`.

`200` means `installed` or `already_ready`; `202` means a non-allowlisted
managed package was queued for the existing approval flow
(`pending_approval`); `409` means `blocked` (non-allowlisted global install —
the command is returned), `manual` (operator-owned prerequisite), or `failed`.
The response always includes the plan before (`plan`) and after (`result`) the
attempt.

Only packages in the optional catalogue may be installed through a `runtime:`
target; any other id returns `404`.

- **Source:** [`app/api/v1/dependencies/install/route.ts`](../app/api/v1/dependencies/install/route.ts)

### `GET /api/v1/dependencies/optional`

The optional-package catalogue with live state, grouped by category
(`embeddings`, `agent-runtimes`, `messaging`, `connectors`). Each entry
carries what installing it enables, what keeps working without it, an
approximate `sizeMb`, and the `runtime:<package>` target to pass to the install
route. Query: `?category=<id>` narrows to one category.

- **Source:** [`app/api/v1/dependencies/optional/route.ts`](../app/api/v1/dependencies/optional/route.ts)

---

## Skills

Packaged built-in skills are always readable. User skills are layered on top
from the repos in the `skill_repos` DB table (ADR-0074) and override built-ins
with the same id. Repos are scanned in the order they were added — a later
repo's skill overrides an earlier repo's (and built-ins) on id collision, so
a team-shared repo can be layered under a personal one. Writes and deletes
always target the one repo flagged `writable`, so the rest can be read-only
clones; `POST /api/v1/skills` and friends 503 with "No writable skill repo is
configured" until at least one repo exists (the first repo created becomes
writable automatically unless `writable: false` is passed explicitly).

### `GET` / `POST /api/v1/skills`

List skills or create/overwrite one in the writable repo. Body:
`{ id, content }`; ids are letters, digits, and hyphens. Returns `201` with the
stored skill.

### `GET` / `PUT` / `DELETE /api/v1/skills/[id]`

Read, update, or delete one skill. Writes always target the single writable
repo; missing ids return 404.

### `GET /api/v1/skills/repos`

List configured skill repos: `{ repos: [{ id, path, label, writable, enabled, created_at, updated_at }] }`.

### `POST /api/v1/skills/repos`

Add a repo. Body: `{ path, label?, writable? }`. `path` must already exist
and be a directory; 409 if a repo for that path already exists.

### `GET|PATCH|DELETE /api/v1/skills/repos/[id]`

Fetch, update (`{ label?, enabled?, writable? }`), or remove one repo.
Setting `writable: true` on one repo clears it on any other.

- **Sources:** [`lib/skills/index.ts`](../lib/skills/index.ts), [`lib/stores/skill-repos.ts`](../lib/stores/skill-repos.ts), [`app/api/v1/skills/route.ts`](../app/api/v1/skills/route.ts), [`app/api/v1/skills/[id]/route.ts`](../app/api/v1/skills/[id]/route.ts), [`app/api/v1/skills/repos/route.ts`](../app/api/v1/skills/repos/route.ts), [`app/api/v1/skills/repos/[id]/route.ts`](../app/api/v1/skills/repos/[id]/route.ts)
- **Agent equivalent:** `list_skills`, `read_skill`, and `write_skill` tools (repo management has no agent tool yet — API only).

### Checked execution and workflows (Unreleased)

These endpoints require unlocked loopback access, reject tailnet identity
headers and return `Cache-Control: no-store`. Reading resources is still inert.
Full-trust scripts are not sandboxed. The selected agent needs the concrete
execution permission; unsupported process ownership fails explicitly.

| Method and path | Request / result |
| --- | --- |
| `GET /api/v1/security/skill-execution` | Policy, safety mode, `execution_available` and discriminated `ownership` availability/backend or refusal reason. |
| `PUT /api/v1/security/skill-execution` | Existing strict policy contract; returns the same status shape. Does not itself execute code. |
| `POST /api/v1/skill-executions` | `{agent_id, skill_id, input_json, workspace}`. Exact invocation JSON remains a string. Returns live request ID and pending proposal, or a checked trusted-revision result. |
| `GET /api/v1/skill-executions/[id]` | Live exact invocation, captured files with hashes/base64, limits and result/error. Never reconstructs consent after restart. |
| `DELETE /api/v1/skill-executions/[id]` | Cancels a pending/running request; does not roll back effects. |
| `POST /api/v1/skill-executions/cleanup` | Conservative recognized dead-owner staging sweep; returns removed and retained entries/reasons. |
| `GET /api/v1/workflow-templates/[skill-id]` | Validates and returns inert selected bundle `workflow.json` as `definitionText` plus revision. |
| `GET /api/v1/workflow-approvals/[id]` | Exact live plan/invocation/captured script review, not a workflow result. |
| `POST /api/v1/workflows` | `{agentId, definitionText, invocationJson?, workspace}`; creates a durable run without executing it. |
| `GET /api/v1/workflows?agentId=...&limit=...&after=...` | Owning agent's runs; default 50, maximum 100. |
| `GET /api/v1/workflows/[id]?agentId=...` | Owning agent's durable run, current version, checked outputs/evidence and pending typed question. |
| `POST /api/v1/workflows/[id]` | `{action, agentId, version}` for `advance`, `cancel`, `reconcile`; `answer` additionally requires exact `revision`, `stepId`, `answerJson`. |

Use the existing pending-action approve/deny endpoints for `execute_skill`,
`execute_workflow` and `authoring_operation`; these kinds additionally enforce the local/unlocked
boundary. Pending is not success. Script plan consent expires after five minutes
and binds exact run, definition, invocation, workspace and captured revisions.
Typed workflow answers never substitute for it. Version conflicts refuse stale
updates. `reconcile` accepts no caller-supplied output: the authorized host must
observe through a declared read-back action and validate the original contract.
Encrypted durable state has terminal retention; live executable grants do not.
See [lifecycle operations](OPERATIONS.md#checked-execution-and-workflow-lifecycle-unreleased).

### Reviewed authoring operations (Unreleased)

The same unlocked loopback/no-store boundary applies. Collection requests are
strict JSON with a maximum 64 KiB body; caller-supplied approval fields are not
accepted. See [extension lifecycle](EXTENDING.md#reviewed-extension-lifecycle).

| Method and path | Request / result |
| --- | --- |
| `POST /api/v1/extension-authoring` | `{action:"create",agentId,workspace,input}` captures an inert synthetic candidate; `{action:"request",agentId,input:{id,stage,fixture_origin?}}` proposes one effect. |
| `GET /api/v1/extension-authoring?id=...&agentId=...` | Owning agent's live session, revision and observed status; not a new grant. |
| `POST /api/v1/contribution-authoring` | `{action:"create",agentId,workspace,input}` proposes actual isolated tests; `{action:"commit"\|"push"\|"draft_pr",agentId,operation_id}` proposes that distinct effect. |
| `GET /api/v1/contribution-authoring?id=...&agentId=...` | Owning agent's live repository/source/test evidence and current stage. |
| `GET /api/v1/authoring-operations/[id]?type=extension` | Exact live files, installed baseline, destination, policy/permission effects and observed result/error. |
| `DELETE /api/v1/authoring-operations/[id]?type=extension` | Cancels pending/running work. Does not roll back effects; unresolved execution remains owned. |

Use `type=contribution` for contribution operation preview/cancellation.
Contribution stages reuse the operation ID but return a new pending proposal and
review revision each time. Complete source/diff previews remain local; the
agent-facing inspection tool returns status metadata only.
Pending-action approval results likewise contain metadata only, so subsequent
model proposal inspection cannot reveal the local code/diff. Approval binds the
trusted pending ID/agent to its exact stage and revision.

Extension stages are `stage`, `test`, `install`, `configure`, `enable`, `verify`,
`disable`, `remove`, `restore` and `discard`. Only `configure` accepts
`fixture_origin`. Restoration selects prior bytes as a candidate, not installed
code; staging/tests/install/enable/verification need fresh reviews. Approval is
the existing local pending-action operation and is consumed once. Sessions
expire after 30 minutes, pending reviews after five minutes. Restart invalidates
both without executing or replaying retained source.

---

## Bridges

### `POST /api/v1/bridges/[id]/webhook`

Inbound receiver for a `webhook` bridge. The caller posts one JSON event;
`type` is the routing key matched against the bridge's routes (exact id,
comma-separated list, or `*`), so routes are the subscription rather than a
payload property. Authentication is the existing proxy gate: loopback or a
whitelisted Tailscale identity only, and locked requests return 423.

Request body (strict JSON, 64 KiB maximum): `{ type, data, role?, id? }`.

- `type` — required lowercase slug matching `[a-z0-9][a-z0-9._-]{0,119}`.
- `data` — required JSON object, at most 32 KiB serialized.
- `role` — optional `user`, `counterpart`, `device`, or `system` (defaults to
  `system`). Use `device` when the paired user is speaking through their own
  companion device: the agent answers directly, in its own voice, instead of
  role-playing the user or a chat participant. `system` events stay
  operational context and are not answered.
- `id` — optional sender-assigned delivery id, at most 200 characters. When
  the body omits it, an `Idempotency-Key` header supplies it. A repeated id
  is acknowledged with `202` and `duplicate: true` without dispatching again
  (per process).

Optional reply target headers (transport metadata, held in adapter memory
only — never persisted or logged). A delivery without `X-Jarela-Reply-Url`
receives no outbound reply (telemetry behavior):

- `X-Jarela-Reply-Url` — loopback `http(s)` URL only (`localhost`,
  `127.0.0.0/8`, or `[::1]`), with no embedded credentials and at most 2048
  characters. The agent posts its final reply there.
- `X-Jarela-Reply-Token` — optional bearer token, at most 512 characters,
  sent verbatim as `Authorization: Bearer <token>` on reply and typing posts.
- `X-Jarela-Device-Name` — optional sender label, flattened to one line and
  truncated to 80 characters; used as the sender name in the prompt and chat
  card.

The outbound reply is one `POST` with a 5 s timeout and redirects disabled:

```http
POST <reply url>
Authorization: Bearer <reply token>        # only when supplied
Content-Type: application/json
```

```json
{ "type": "reply", "bridge_id": "…", "remote_jid": "…", "text": "…" }
```

A non-2xx or network failure marks the send failed; there is no retry or
durable outbox. Typing indicators post
`{ "type": "typing", "bridge_id", "remote_jid", "typing": boolean }`
best-effort with a 2 s timeout and swallow failures.

Returns `202 { accepted: true, routed, duplicate }` once the event is handed
to the bridge adapter; the agent run is never awaited. `routed: false` means
no route matched, so no thread or run was created.

Errors: `400` malformed JSON, a schema violation (including unknown top-level
fields), oversized `data`, an invalid `X-Jarela-Reply-Url` (not a loopback
http(s) URL), an over-long `X-Jarela-Reply-Token`, or an over-long
`Idempotency-Key`; `404` unknown, wrong-kind, or disabled bridge; `413` body
over 64 KiB; `415` non-JSON content type; `423` while the master key is
locked; `503` when the bridge is enabled but not running.

- **Source:** [`app/api/v1/bridges/[id]/webhook/route.ts`](../app/api/v1/bridges/[id]/webhook/route.ts)

---

## Models

### `GET /api/v1/models`

List model configs (per-model parameter presets that agents bind to). Each row includes `is_default` and `enabled`.

### `POST /api/v1/models`

Upsert a model config. Omitting `is_default` keeps the existing flag; `is_default: true` clears the flag on every other row and re-enables the model.

- **Source:** [`app/api/v1/models/route.ts`](../app/api/v1/models/route.ts)

### `PATCH /api/v1/models/[name]`

Change model state without rewriting params. Body: `{ "enabled"?: boolean, "is_default"?: true }` (at least one field; `enabled: false` with `is_default: true` is rejected with 400). Each request runs in one transaction:

- `is_default: true` moves the default to this model. Returns 409 if the model is disabled.
- `enabled: false` hides the model from model selection and runtime default/router resolution. Disabling the default promotes the first other enabled model. Disabling the last enabled model returns 409.
- Returns 404 for an unknown model.

See [ADR-0102](adr/0102-model-config-enable-toggle.md).

- **Source:** [`app/api/v1/models/[name]/route.ts`](../app/api/v1/models/[name]/route.ts)

### `PUT /api/v1/models/[name]`

Create or replace a model config. Body:
`{ provider, model_id, params?, is_default?, credential_id?: string|null }`.
Echoed inline secret fields keep their stored values. Runs under the per-name
model mutation lock; the response is the redacted model row with resolved
metadata and `is_default`/`enabled` booleans.

### `DELETE /api/v1/models/[name]`

Delete a model config. Returns `{ deleted: true }`, or `404` when the config
does not exist. Agents bound to the deleted config are cleared; if it was the
default, the next enabled config is promoted when one exists.

### `POST /api/v1/models/[name]/compact-threads`

Pre-compact every thread bound to this model before switching it to a smaller
context window. Body:
`{ using: { provider, model_id, params? }, keep_last?: 1..50 }`; `using` is the
old provider snapshot so the summaries are built with the model being replaced,
and `keep_last` defaults to 8. Returns
`{ compacted, skipped, errors: [{ thread_id, error }] }`. Skipped threads are
already short or have a manual compaction running; one thread's failure does
not abort the rest.

---

## Providers

### `GET /api/v1/providers`

Lists every registered LLM provider name (built-in + external `.cjs`
plugins under `~/.jarela/providers/`).

- **Source:** [`app/api/v1/providers/route.ts`](../app/api/v1/providers/route.ts)
- **Agent equivalent:** `list_providers` and `describe_provider` tools.

### `GET /api/v1/providers/{provider}/models`

Lists models available from the selected provider. For OpenAI, Anthropic,
Gemini, DeepSeek, OpenRouter, GitHub Copilot, and provider plugins that
implement `listModels`, Jarela discovers models from the provider API when
credentials are configured. OpenRouter's catalog endpoint is public, so its
model list is available without a key. Anthropic, Gemini, and DeepSeek use
curated lists when no API key is configured; GitHub Copilot may also use its
curated list when live discovery is unavailable. GET results are cached per
provider for up to 10 minutes; add `?fresh=1` to bypass that server cache.

`POST` to the same route accepts `{ "params": { ... } }` for credentials or
endpoint settings not yet saved in the model config. These responses are not
cached.

Each model row includes the seven capability booleans and an optional `media`
profile (image detail/limits, native PDF/audio/video support). It may also carry
measured `speed` stats (TTFT and output-tokens-per-second percentiles), derived
`speed_tags`, `capability_tags`, and default `workload` tags. The media/speed/tag
fields are display and selection hints; they are not persisted into model config
params except for user workload tags. Unknown or missing live facts remain
`unknown` rather than being guessed false.

- **Source:** [`app/api/v1/providers/[provider]/models/route.ts`](../app/api/v1/providers/[provider]/models/route.ts)

### `POST /api/v1/providers/[provider]/probe`

Send a one-token chat `ping` to confirm that `model_id` and the supplied
params respond. Body:
`{ model_id, params?, name?, credential_id? }`; params are layered
saved credential → saved model config → request body. Returns HTTP 200 with
`{ ok: true }` or `{ ok: false, error }` — probe failures are domain results,
not HTTP errors. Times out after 15 seconds.

- **Source:** [`app/api/v1/providers/[provider]/probe/route.ts`](../app/api/v1/providers/[provider]/probe/route.ts)

---

## Security and screen lock

These routes broker the local at-rest PIN and the UI lock overlays. None
returns key material or stored secrets.

### `GET /api/v1/security/state`

Returns `{ state, source, pin_enabled, screen_locked, idle_timeout_ms }` so the
boot splash, Settings panel, and mobile PWA can decide which lock UI to show.

### `POST /api/v1/security/pin`

Enable, change, or disable the at-rest PIN (ADR-0063). Loopback only. Body is
a discriminated union: `{ action: "enable", newPin }`,
`{ action: "change", currentPin, newPin }`, or
`{ action: "disable", currentPin }`. Success returns
`{ ok: true, source }`; possible failures include `401 invalid-pin`,
`409 wrong-state`, `423 locked`, and `429 rate-limited` with `Retry-After`.

### `POST /api/v1/security/unlock`

Decrypt the PIN-wrapped master key with `{ pin }`. Returns `409 not-locked`
when the key is already open. Rate-limited per caller (three attempts, then
exponential backoff capped at five minutes). The bucket is the caller's
`Tailscale-User-Login`, or one shared `loopback` bucket without it;
`X-Forwarded-For` is never trusted.

### `POST /api/v1/security/verify-pin`

Verify `{ pin }` for the screen-lock overlay without touching the in-memory
master key. Returns `409 no-pin` when no PIN is configured and shares the
`verify-pin` rate-limit bucket.

### `POST /api/v1/security/devices`

Enrol a phone for Face ID unlock of the idle screen lock (ADR-0155). Body
`{ pin, label, secret }`: `label` is 1 to 64 characters and `secret` is 32
random bytes as base64url (43 characters) generated on the device. The PIN is
verified exactly as for `verify-pin` and shares its rate-limit bucket. The
caller's `Tailscale-User-Login` (none on loopback) is recorded and `device-unlock`
later requires the same identity. Returns `201 { device_id }`. Failures:
`400 bad-request` (bad body) or `400 bad-pin` (not six digits), `401 invalid-pin`, `409 no-pin`, `409 device-limit` (the limit
is the environment variable `JARELA_SCREEN_UNLOCK_MAX_DEVICES`, default 5),
`423 locked` while the master key is locked, and `429` with `Retry-After`. The
secret is stored only as a SHA-256 hash and is never returned. A phone that has
not been used for `JARELA_SCREEN_UNLOCK_DEVICE_TTL_DAYS` days (default 90) is
removed first, so an expired phone frees its slot and gets `401 invalid-device`.

`GET /api/v1/security/devices` lists the enrolled devices as
`{ id, label, identity, created_at, last_used_at }` (never the hash) and
`DELETE /api/v1/security/devices/{id}` revokes one (`204`, or `404` for an
unknown id). Both are loopback-only (`403 loopback-only`). A PIN change or
disable revokes every device.

### `POST /api/v1/security/device-unlock`

Clear the idle screen lock with `{ device_id, secret }`. This never unlocks the
master key and never touches it: while the master key is locked it answers
`423 locked`. Returns `200 { ok: true }`, also when the screen was not locked.
An unknown device id, a wrong secret and a different Tailscale identity all
return the same `401 invalid-device`. `409 no-pin` when no PIN is configured and
`429` with `Retry-After` after repeated failures. They are counted per caller
identity in a bucket of their own, so they never spend PIN attempts and a
success never resets PIN lockout. A bad body is `400 bad-request`.

### `GET` / `PATCH /api/v1/security/idle-timeout`

Read or set the screen-lock idle timeout as `{ idle_timeout_ms }`, an integer
from `0` (disabled) to 24 hours. The value persists in app settings.

---

## Redaction

### `GET` / `PATCH /api/v1/redaction`

`GET` returns the current outbound-redaction state: `{ enabled, config_path,
config_exists, defaults, active }`. `PATCH` accepts `{ enabled: boolean }`
and returns the new `{ enabled }` value. The active pattern file is read from
the data directory and user edits are never rewritten; `redaction/init` only
creates the file when it is absent.

### `POST /api/v1/redaction/init`

Materialize the default redaction-pattern file on disk. Idempotent: if the
file already exists it is left untouched. Returns `{ path, created }`.

---

## Page capture (browser extension)

### `POST /api/v1/page-capture`

Receives a page-capture upload from the browser extension and routes it
into the most recently active thread on the default agent.

Request body (JSON):

| field                  | type   | required | notes                                                                                       |
| ---------------------- | ------ | -------- | ------------------------------------------------------------------------------------------- |
| `url`                  | string | yes      | Page URL the element was picked from.                                                       |
| `text`                 | string | yes      | Element text content (truncated to 100 KB UTF-8 server-side).                              |
| `capturedAt`           | string | yes      | ISO-8601 timestamp.                                                                         |
| `title`                | string | no       | Document title (≤500 chars).                                                                |
| `selector`             | string | no       | CSS selector path of the picked element (≤ 2000 chars).                                     |
| `tagName`              | string | no       | Tag name of the picked element (≤ 64 chars).                                                |
| `screenshot`           | string | no       | Base64-encoded PNG of just the picked element (≤ 4 MB encoded). No `data:` URL prefix.     |
| `screenshotMediaType`  | string | no       | MIME type for the screenshot (default `image/png`).                                         |

When `screenshot` is present the persisted user message is stored as a
multipart `ContentPart[]` of `[text, image]` so the chat UI renders the
picture inline and vision-capable models see it on the silent observer
turn that fires immediately after.

Response: `{ thread_id, msg_id, agent_id, agent_name, thread_title, created_thread, truncated, originalBytes }`.

### `OPTIONS /api/v1/page-capture`

CORS preflight.

- **Source:** [`app/api/v1/page-capture/route.ts`](../app/api/v1/page-capture/route.ts), [`lib/api/page-capture.ts`](../lib/api/page-capture.ts)
- **Auth:** loopback only (`Host:` must be `localhost` / `127.0.0.1`); CORS reflects the request `Origin` so the extension passes preflight.

---

## Browser-extension surface (`@public-internal`)

These loopback-only routes are the contract between the Jarela server and the
paired MV3 browser extension. They are stable for the extension's protocol, but
they are not part of the app-integration contract and may change when the
extension does.

| Method | Route | Purpose |
| --- | --- | --- |
| `GET` | `/api/v1/extension/agents` | Agents selectable from the extension |
| `POST` | `/api/v1/extension/turn` | Generic turn request from the extension |
| `POST` | `/api/v1/extension/fill` | Fill-form turn |
| `POST` | `/api/v1/extension/refine` | Refine turn |
| `POST` | `/api/v1/extension/form-submission` | Preference observation |
| `POST` | `/api/v1/extension/browser/activate` | Focus a tab by id |
| `GET` / `POST` / `DELETE` | `/api/v1/extension/browser/foreground` | Poll/record/retract the ambient foreground page |
| `GET` | `/api/v1/extension/browser/history` | Sanitized command history |
| `GET` / `POST` | `/api/v1/extension/browser/poll` | Long-poll for pending browser commands |
| `POST` | `/api/v1/extension/browser/progress` | In-flight command heartbeat |
| `POST` | `/api/v1/extension/browser/result` | Post a command outcome |
| `POST` | `/api/v1/extension/browser/retry` | Retry a sanitized command |
| `GET` | `/api/v1/extension/browser/status` | Extension connectivity and queue depth |
| `GET` | `/api/v1/extension/browser/tabs` | Sanitized tab inventory |

The extension dispatcher lives in
[`browser-extension/lib/browser-control.mjs`](../browser-extension/lib/browser-control.mjs);
the server side lives in [`lib/api/browser-control.ts`](../lib/api/browser-control.ts)
and [`lib/stores/browser-command-log.ts`](../lib/stores/browser-command-log.ts).

---

## Events (notification stream)

### `GET /api/v1/events`

Server-Sent Events stream of in-process notifications and transient app state
updates. Run completion, watcher fires, queue progress, and bridge messages are
replayable notifications; `activity_update` is `{ type, active_runs }`, a
snapshot on connection and a transient update when a run starts or finishes.
It has no replay timestamp and does not advance the replay cursor or consume
notification history.

- **Source:** [`app/api/v1/events/route.ts`](../app/api/v1/events/route.ts)
- **Event types:** see `lib/notifications/bus.ts` for the full union (`run_completed`, `task_completed`, `bridge_message_received`, etc.)

---

## Out of scope (UI-internal routes)

The following endpoints exist but are NOT part of this contract — they
serve the in-app UI and are subject to change without notice:

- `/api/v1/health/probes`
- `/api/v1/events/test`
- `/api/v1/threads/[thread_id]/activity`
- `/api/v1/threads/[thread_id]/context-pin`
- `/api/v1/delegations/codex/[job_id]`
- `/api/v1/agents/[id]/compact`, `/display-filters`, `/thread`
- `/api/v1/providers/github-copilot/auth`
- `/api/v1/extensions/...`
- `/api/v1/integrations/...`
- `/api/v1/mcp-servers/...`
- `/api/v1/scheduled-tasks/...`
- `/api/v1/watchers/...`
- `/api/v1/memory/...`
- `/api/v1/dashboard/...`
- `/api/v1/voice/...`
- `/api/v1/images/...`
- `/api/v1/documents/...`
- `/api/v1/env-sync/...`
- `/api/v1/proxy-config/...`
- `/api/v1/access/...`
- `/api/v1/config/...`
- `/api/v1/harnesses/...`

If you build something that depends on any of these, file an issue so we
can decide whether to promote them to `@public`.
