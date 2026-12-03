# ADR-0144: MCP-backed watchers gated by agent tool enablement

Status: **Accepted**

Date: 2026-12-03

Related: [ADR-0027](./0027-event-driven-watchers.md) (event-driven watchers;
its built-in-only rule is amended here), [ADR-0031](./0031-script-backed-watcher-reactions.md)
and [ADR-0032](./0032-script-backed-scheduled-tasks.md) (reaction modes),
[ADR-0038](./0038-tool-capability-axis.md) (capability axis).

## Context

ADR-0027 restricted watchers to built-in read-only tools. The poll runs on a
scheduler tick with no agent turn, no thread, and no per-request permission
context, and every poll repeats the call. Built-in tools declare `read`
capability statically, which is what makes repeated polling safe. MCP was
deferred explicitly: MCP-only tools "can't be polled until we have a
context-free invocation path for MCP."

Users want change-based activation over state that is only reachable through
MCP servers (for example unread mail from an MCP mail server). MCP tools are
uniformly `execute`, and their `readOnlyHint` annotations are server-supplied
and deliberately untrusted by this codebase, so neither the static capability
axis nor the annotations can serve as the watch grant.

Without a gate, adding MCP to the watcher path would let a persisted cron row
repeat any MCP call — including destructive ones — with no agent in the loop.

## Decision

1. **Watcher rows may name an MCP tool.** A new agent-facing tool
   `schedule_mcp_watcher` creates them. `schedule_watcher` keeps its existing
   built-in-read-only contract; its description points to the new tool for
   MCP targets.
2. **The grant is the owning agent's explicit tool list.** The MCP tool must
   appear in `agent_configs.tools` for `watcher.agent_id`. The catalog policy
   (`applyAgentPermissionsToCatalog`) is then applied for missing
   credentials/dependencies (`unavailable`), disabled servers, and live tool
   loading, but it is not sufficient on its own: a server can annotate a tool
   with a basic category (Files, Web, …), which the catalog would otherwise
   treat as a basic-default grant. MCP annotations must never mint watch
   permission.
3. **The grant is re-checked on every poll** through one shared resolver,
   [lib/tools/runtime/mcp-watch-target.ts](../../lib/tools/runtime/mcp-watch-target.ts).
   Removing the tool from the agent, a missing credential, or a disconnected
   server turns the next poll into a recorded `last_error` instead of an
   invocation. The watcher stays enabled and recovers when the grant returns.
4. **Invocation is bounded.** The resolved tool is invoked through the same
   wall-clock guard the agent runtime applies to MCP tools. Diff, fingerprint
   (SHA-256 of the stringified result), first-poll-seeds-silently, and the
   `agent_prompt`/`script` reactions are unchanged.
5. **Names must be unambiguous.** A creation request whose name collides with
   a built-in or external drop-in tool is refused; at poll time a built-in of
   the same name always wins. A name exposed by more than one enabled MCP
   server is refused rather than resolved to one server.
6. **MCP annotations gate nothing.** They may inform display only. MCP tools
   are not re-registered as built-ins; they reach the poller through the
   resolver above.
7. **Polls are bounded.** Each MCP poll races a 60-second timeout and throws
   on expiry. A hung server is recorded as `last_error` instead of being
   fingerprinted as successful output, and the scheduler tick cannot hold for
   the agent wall-clock budget. The agent wall-clock wrapper is deliberately
   not used: it resolves timeouts as receipts and interprets the reserved
   `deadline_ms`/`async_run`/`stream` args, either of which corrupts the
   fingerprint.

## Consequences

- Good — MCP state can be watched with zero LLM tokens between diffs, and the
  agent is re-engaged with a previous→current diff exactly like a built-in
  watcher.
- Good — revocation is automatic and observable: editing the agent's tool list
  (or an integration outage) stops invocations on the next tick and surfaces
  `last_error` on the row.
- Good — no persistence schema change; existing `tool_name` / `tool_args`
  columns carry the MCP target.
- Bad — there is no static read-only guarantee. If an operator enables a
  write MCP tool and creates a watcher over it, every poll repeats the side
  effect. The tool description forbids watching send/create/delete/update
  tools, but nothing enforces it. The agent toolset is an explicit human
  grant, and this trade-off was accepted for the generic wrapper.
- Bad — MCP tool names are not server-prefixed. Names exposed by more than one
  enabled server are refused, so an operator must remove or rename a duplicate
  before it can be watched; server-qualified watch targets are deferred.
- Bad — the watcher row does not persist whether its target was built-in or
  MCP. Creation refuses collisions with the built-in and external tools loaded
  at that moment, but if such a tool is unregistered later while an MCP server
  exposes the same name, the next poll would resolve the MCP tool. Persisting
  the source kind is deferred.
- Bad — the watcher HTTP/UI creation path remains built-in-only; MCP watchers
  are created through the agent tool for now.
- Neutral — each due poll re-resolves the catalog; the MCP client cache makes
  this cheap unless a server is reconnecting.

## Alternatives considered

- **Environment allowlist (`JARELA_MCP_POLL_TOOLS`).** Safe and static, but
  per-deployment and not "any MCP tool enabled to the agent"; rejected for
  this feature.
- **Per-tool "allow polling" toggle in the MCP panel.** Better UX, but needs a
  persistence change plus API and UI work; deferred.
- **Trust `readOnlyHint`.** Rejected. Server-supplied metadata is untrusted
  ([lib/mcp/Agent.md](../../lib/mcp/Agent.md)); a server could self-authorize
  repeated calls.
- **A generic probe tool carrying `{server, tool}` in its args.** Equivalent
  capability with an extra envelope, and it hides the real tool name in the
  watcher list and firing prompt; rejected in favour of real names.
