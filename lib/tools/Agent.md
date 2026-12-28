---
description: "Use when: implementing, fixing, or testing tools in lib/tools/"
tools: [read, edit, search, execute]
reasoning-effort: high
---

# Tools Module Agent

Scope: `lib/tools/` — built-in tool definitions, registration metadata,
categories and capabilities, dependency declarations, package bundles, and MCP
catalog integration.

Follow [AGENTS.md](../../AGENTS.md) and the [MCP guide](../mcp/Agent.md).
Public consumers import from [index.ts](./index.ts) and
[runtime/types.ts](./runtime/types.ts); keep that facade stable.

## Boundary

- `lib/tools/` owns built-in definitions and their category/capability/
  integration/dependency metadata. The runtime catalog applies agent
  permissions; tools never authorize themselves.
- Registration happens at module load. Adding a built-in touches the tool file
  and one side-effect import in [runtime/builtins.ts](./runtime/builtins.ts).
  There is no central tool map.
- MCP tools are discovered in `lib/mcp/` and merged into the catalog with
  `source: "mcp"`; they are not re-registered here.
- The public surface is `Capability`, `ToolCategory`, `ToolGroup`,
  `BuiltinCategory`, and `registerTools` from [runtime/registry.ts](./runtime/registry.ts);
  everything else there is internal runtime API.

## Tool contract and description quality

The tool name, description, schema, and output are the model-facing interface;
treat them as product surface.

- **Name:** snake_case `verb_object`, globally unique. A rename is a catalog
  breaking change: update permissions, allowlists, tests, and docs together.
- **Description:** state what it does, when to use it, when *not* to use it,
  input semantics, output shape, side effects, and refusal behavior. Explicit
  negative constraints are part of the contract — see
  [authoring-operations.ts](./general/authoring-operations.ts) for the
  "pending is not success" and "does not approve" style. Do not write a
  one-line description for a tool with side effects.
- **Schema:** a typed Zod object with bounded strings, arrays, and numbers;
  prefer `z.strictObject` for new tools that must reject unknown fields, and
  match the owning module's existing style. Never accept an untyped record or a
  parameter that grants authority the tool does not own (publication, approval,
  installation).
- **Output:** return a JSON string (or `AsyncGenerator<string>` when streaming)
  with stable named fields. Refusals return the documented structured shape;
  they are not silent success. Never return `undefined`, bare prose, or a
  success shape for failed work.
- **Capability:** register the narrowest true class — `read` has no side
  effects, `write` mutates persisted or user-visible state, `execute` runs
  external commands or effects. Mixed bundles register per capability bucket.
- **Scope:** no module-level mutable state. Read thread/agent identity from the
  LangGraph `config`; write idempotently or read back after the write.
- **Secrets:** resolve credentials inside the owning integration/auth helper.
  Never put a secret in the description, output, or error message.

## Standard patterns

### 1. Define and register a built-in

```typescript
import { tool } from "@langchain/core/tools";
import { z } from "zod";
import { assertMemoryExposable, getMemory } from "@/lib/stores/memory";
import { registerLangChainPackage } from "../packages/langchain-package";

const schema = z.strictObject({ namespace: z.string(), key: z.string() });

export const memoryReadTool = tool(
  async ({ namespace, key }) => {
    assertMemoryExposable(namespace); // a model-facing read never returns secrets
    return getMemory(namespace, key)?.value ?? "null";
  },
  {
    name: "memory_read",
    description: "Read one memory value. Does not create or modify memory.",
    schema,
  },
);

registerLangChainPackage({ category: "Memory", tools: { read: [memoryReadTool] } });
```

Then append `import "../general/memory";` (or the new module) to
[runtime/builtins.ts](./runtime/builtins.ts). Duplicate names throw at
registration; that is a bug, not a warning. `registerTools(category,
capability, tools, integration?, dependencies?)` is the lower-level entry point
used by the package loader.

### 2. Stream output

Return an `AsyncGenerator<string>` and register under the correct capability.
The registry wraps every built-in with the wall-clock guard in
[support/wallclock.ts](./support/wallclock.ts); do not add a second timeout
wrapper or a manual abort loop.

### 3. Register package bundles

Use [langchain-package.ts](./packages/langchain-package.ts) with read, write,
and execute buckets. It also wires the optional auth bridge (environment first,
then the encrypted integration store, then a not-configured error) and
dependency declarations. The resolver it registers must stay synchronous
unless the package supplies an async `resolveStoreAuth` and the saved credential needs it: published
packages such as `github-langchain` and `jira-align-langchain` call the
resolver without `await`, and a Promise there becomes `Bearer undefined`
(#1139). Test auth wiring against the real package, loaded the way the host
loads it (`require`, the CJS build). Declare binaries/packages with `DependencySpec` so the
catalog marks the tool unavailable instead of failing mid-call (ADR-0121).

Optional-package lookups in [optional-package.ts](./packages/optional-package.ts)
are memoized per package name, packages dir, workspace-fallback flag, and cwd,
covering loaded, missing, and failed loads. A failed load logs
`[optional-package] failed to load ...` once per cache entry instead of on every
`optionalTools` proxy access or `optionalFunction` call; missing packages stay
silent, and `testOverrides` bypass the cache. Call `clearOptionalPackageCache()`
after installing, removing, or changing a package on disk;
`reloadDefaultPackages()` calls it before re-registering so runtime package
installs and uninstalls take effect.

Deleting a manifest through
[package-manifests.ts](./packages/package-manifests.ts) reloads the loader and,
when that reload reports no errors, prunes tool names that were registered
before the delete and are gone after it from every agent's allowlist and
`tool_credentials` via `removeToolsFromAgentConfigs`. Tool names come from the
package instance (`instance.name`), not the manifest filename, so deletion
diffs `registeredNames()` around the reload instead of guessing; a reload with
errors skips cleanup so a transient load failure cannot revoke permissions.

### 4. Consume MCP tools

`getMcpTools()` and `getMcpToolMeta()` in [lib/mcp/client.ts](../mcp/client.ts)
are the only loading surface. Never construct an `MCPAdapter` in a tool module,
and call `invalidateMcpTools()` from every server CRUD or proposal mutation.
MCP tools are uniformly `execute`; do not add a tool-local permission path.

MCP tools stay unregistered in the built-in registry. MCP-backed watchers
(`schedule_mcp_watcher`) reach them through
[runtime/mcp-watch-target.ts](./runtime/mcp-watch-target.ts), which treats the
owning agent's enabled toolset as the poll grant and re-checks it on every
poll; the tool module never reads agent config itself.

### 5. Let the catalog apply policy

Permissions, capability filtering, hot-load selection, and the tool bind budget
are applied in [runtime/catalog.ts](./runtime/catalog.ts). A tool receives only
the calls that survived those filters; it must not re-read agent configuration
or grant itself access.

The read-only `list_tools` introspection tool is the deliberate exception: it
resolves the current run's model config (`agent_run_config.model_config_name`,
then the agent's `model_config_name`, then the default config) and derives the
definition cap from
[getEffectiveModelToolLimits()](../providers/tool-limit.ts), so its listing uses
the same cap as the turn's bound set instead of the global
`providerToolLimit`.

### 6. Put provider backends behind a registry

Media tools that can run on more than one provider select an implementation from
a registry instead of branching on provider inside the tool. `generate_image`
uses [web/image-backends.ts](./web/image-backends.ts) (`IMAGE_BACKENDS` keyed by
`google`/`openrouter`); each backend owns its request shape, credential,
timeout, and error mapping. Provider resolution is explicit — the `provider`
argument, then a namespaced model id, then the global Tools setting — with no
key-presence inference and no silent failover. Client-safe catalog rows live in
[web/image-catalog.ts](./web/image-catalog.ts); do not import stores or server
code there.

## Anti-patterns

- **Loose input schema** — a permissive object or `any` lets the model send
  malformed arguments. Use `z.strictObject` with bounds.
- **Orphan tool** — a tool without its side-effect import in
  [runtime/builtins.ts](./runtime/builtins.ts) is unreachable. Do not invent a
  central `TOOLS_CATALOG`; registration is the registry call plus that import.
- **Success-shaped refusal** — returning `{ ok: true }`, an empty string, or
  prose when work failed hides the failure from the agent and the UI.
- **Streaming type mismatch** — a function declared as an async generator must
  actually `yield`; an `async` function returning one value is a contract bug.
- **Global mutable state** — concurrent calls interfere. Use parameters and
  request-scoped state.
- **Authority parameters or self-approval** — tools must not accept
  publication/approval/installation grants they do not own, and must not treat
  an acknowledgement as proof of downstream completion.
- **Re-registering MCP tools** — they are discovered at runtime; registering
  them as built-ins duplicates the catalog and bypasses MCP policy.
- **Secrets in descriptions or output** — they end up in prompts, logs, and
  transcripts.
- **Per-tool timeout wrappers** — the wall-clock guard already bounds every
  built-in call.

## File map

| Concern | Files |
| --- | --- |
| Public facade | [index.ts](./index.ts), [runtime/types.ts](./runtime/types.ts), [core/index.ts](./core/index.ts) |
| Registry and catalog | [runtime/registry.ts](./runtime/registry.ts), [runtime/catalog.ts](./runtime/catalog.ts), [runtime/runtime.ts](./runtime/runtime.ts), [runtime/categories.ts](./runtime/categories.ts) |
| Built-in barrel | [runtime/builtins.ts](./runtime/builtins.ts) |
| Domain tools | [general/](./general/), [filesystem/](./filesystem/), [web/](./web/), [communications/](./communications/), [delegation/](./delegation/), [security/](./security/), [system/](./system/) |
| Media backends | [web/image-backends.ts](./web/image-backends.ts) (Google/OpenRouter image registry), [web/image-catalog.ts](./web/image-catalog.ts) (client-safe catalog rows), [web/generate_image.ts](./web/generate_image.ts), [web/generate_voice.ts](./web/generate_voice.ts) |
| Automation activity | [general/automation-activity.ts](./general/automation-activity.ts) (read-only ledger), [general/schedule.ts](./general/schedule.ts), [general/watcher.ts](./general/watcher.ts), [general/mcp-watcher.ts](./general/mcp-watcher.ts) |
| Delegation supervision | [delegation/delegation-contract.ts](./delegation/delegation-contract.ts) (preflight, prompt rendering, delegate-report parsing, evidence review, cadence), [delegation/chief-of-staff.ts](./delegation/chief-of-staff.ts) (read-only tools), [delegation/delegate-support.ts](./delegation/delegate-support.ts) (shared workspace, label and progress helpers for the claude/codex/copilot delegates), [delegation/delegate-jobs.ts](./delegation/delegate-jobs.ts) (shared background job store, plus the codex and copilot job-status readers) |
| Programmatic agent sessions | [delegation/agent-session.ts](./delegation/agent-session.ts) (`agent_session` tool and in-memory registry), [delegation/claude-agent-session.ts](./delegation/claude-agent-session.ts), [delegation/codex-agent-session.ts](./delegation/codex-agent-session.ts), [delegation/copilot-agent-session.ts](./delegation/copilot-agent-session.ts) |
| Packages | [packages/langchain-package.ts](./packages/langchain-package.ts), [packages/langchain-packages.ts](./packages/langchain-packages.ts), [packages/default-packages.ts](./packages/default-packages.ts) |
| Support | [support/wallclock.ts](./support/wallclock.ts), [support/agent-context.ts](./support/agent-context.ts) (`agentIdFromConfig`), [support/credential-health-observer.ts](./support/credential-health-observer.ts) (records verified/invalid credential state from integration-tool outcomes) |

Tests are co-located with each tool module (for example
[general/authoring.test.ts](./general/authoring.test.ts)) and with the runtime
(for example [runtime/registry.test.ts](./runtime/registry.test.ts),
[runtime/capability-coverage.test.ts](./runtime/capability-coverage.test.ts),
[runtime/dependency-gating.test.ts](./runtime/dependency-gating.test.ts)).

## Testing requirements

- Registration: assert `registeredCapability()` and `registeredCategory()` for
  every new tool; use `_resetRegistry()` when a test registers fixtures.
- Schema: `convertToOpenAITool()` must show `additionalProperties: false`, and
  unknown or authority-granting parameters must be rejected.
- Behavior: cover the happy path, the documented refusal shape, error handling,
  and read-back for writes.
- Streaming: assert multiple ordered chunks and cleanup on early consumer exit.
- Optional runtimes: load SDKs through `requireRuntimePackage`; tests inject a
  fake module with `_setRuntimePackageForTests` and never install or spawn the
  real agent runtime.
- Isolation: use temporary directories and mocked network/MCP boundaries; never
  spawn a real MCP server in a unit test.
- Run the focused Vitest files, `npx tsc --noEmit`, and `npm run lint`.

## Review checks

- [ ] Root workflow followed: tier classified from every module touched, chief-of-staff workflow used when two or more modules change, and each `npm run check:impact` follow-up done or recorded (see Module review and feature contracts in AGENTS.md).
- [ ] Tool name is unique, snake_case, and unchanged unless a rename was
      coordinated.
- [ ] Typed Zod schema with bounds; strict where unknown keys must be rejected.
- [ ] Description states when to use and when not to use the tool.
- [ ] Output is a documented string/stream shape; refusals are explicit.
- [ ] Capability and category are the narrowest true values.
- [ ] Multi-provider media tools dispatch through a backend registry with
      explicit selection; provider keys resolve server-side and never fail over
      silently.
- [ ] Tool module is imported from `runtime/builtins.ts`.
- [ ] `list_tools` resolves its definition cap from the run's model config via
      `getEffectiveModelToolLimits()`, not the global `providerToolLimit`.
- [ ] MCP tools are consumed, not re-registered.
- [ ] Manifest deletion prunes vanished tool ids from agent configs only after
      an error-free reload.
- [ ] Registration, schema, behavior, and streaming tests pass.
- [ ] `npx tsc --noEmit` and `npm run lint` pass.
