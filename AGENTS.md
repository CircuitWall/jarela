<!-- BEGIN:nextjs-agent-rules -->

## This is NOT the Next.js you know

This version has breaking changes — APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in `node_modules/next/dist/docs/` (resolved from this file's directory; in monorepos the `next` package may not be visible from the repo root) before writing any code. Heed deprecation notices.

This block is written and re-added by `next dev` — verify at `node_modules/next/dist/server/lib/generate-agent-files.js`. Removing it from a diff only re-creates the uncommitted change; committing it with your work keeps the tree clean.

<!-- END:nextjs-agent-rules -->

# Jarela Project Instructions

These shared instructions apply to coding agents working in this repository. `CLAUDE.md` imports this file for Claude Code compatibility.

## Stack

- **Runtime:** Next.js 16 (App Router) on Node 24.15.0+ (24.x), or 26+
- **UI:** React 19, Tailwind, lucide-react, react-markdown
- **Agents:** LangGraph (`@langchain/langgraph` + SQLite checkpoint)
- **Providers:** Anthropic, OpenAI, Google GenAI, DeepSeek, GitHub Copilot, OpenRouter; Cohere via the LangChain bridge
- **Tools:** MCP via `@langchain/mcp-adapters` + built-ins under `lib/tools/`
- **Persistence:** SQLite under the platform data directory (`%LOCALAPPDATA%\Jarela` on Windows, `~/.jarela` on macOS/Linux; configurable via `JARELA_DB_DIR`)
- **Validation:** zod
- **Streaming:** SSE (EventSource) + undici
- **PWA:** Serwist (`@serwist/next`)

## Layout

```text
app/          # Next.js routes (UI + /api)
api/          # Shared client/types for the API surface
components/   # React components by domain
contexts/     # React contexts
hooks/        # React hooks
public/       # Static + PWA manifest
scripts/      # Maintenance / live tests
lib/
  agents/ providers/ tools/   # LangGraph, LLM adapters, built-in tools
  mcp/ db/ stores/            # MCP glue, SQLite, memory/settings
  documents/ embeddings/      # RAG indexers, embedding adapters
  integrations/ pricing/      # OAuth/manifests, pricing catalog
  skills/ scheduler/          # Skill discovery/policy, cron jobs
  notifications/ dependencies/  # Local notifications, dependency probes
  voice/ workflows/           # STT/TTS engines, durable workflows
```

## Run And Test

- Dev: `npm run dev`
- Build: `npm run build && npm start`
- Lint: `npm run lint`
- Live tests: `npm run test:live` (smoke), `npm run test:live:full`

## Verified Workflows

Applies to every workflow Jarela ships and every workflow its agents create, follow, or document — including workflow tools, skills, and scheduled procedures.

- **Code first:** if a step can be done by code, it must be done by code — calculations, transformations, branching, iteration, validation. Reuse an authorized typed tool or existing implementation before writing a script.
- Reserve model steps for intent, ambiguity, judgment, and explanation. Label model-generated output and validate every machine-checkable property before downstream use.
- Missing execution support or authorization is a blocker, not permission to bypass policy or pretend a prompt-only step ran.
- Define every building block with explicit **input**, **output**, and **validation** criteria, and validate each output before it becomes the next block's input.
- Prefer executable, deterministic checks (tests, schemas, assertions, scripts), and record the observed evidence. Never mark a step complete without it.
- Never present unchecked assumptions or inferred values as verified facts; preserve unknowns and report validation failures explicitly.

### Fixing reported bugs

A bug report names a symptom. A fix is done when the user can complete the flow, not when the named symptom is gone.

- **Classify before editing.** List the modules the whole fix will touch (UI, store, API route, docs), load each owning `Agent.md`, and pick the tier below. Two or more modules means the chief-of-staff workflow, even for a "small" fix. Persistence or a public interface means Tier 2. A pasted plan or diagnosis does not replace this step.
- **Act on `npm run check:impact` follow-ups** (ADR, guide update, release notes) or record in the PR why each does not apply. Do not leave them unmentioned.
- **Check PR state before pushing.** Run `gh pr view <n> --json state` first: never push to, or describe work as part of, a PR that has already merged.
- **Trace the whole flow before calling it fixed:** trigger → handler → API route → persistence → the next screen or step. For every input a step requires, find where the user supplies it. A control that now renders but leads to a dead end ("enter X first" with no field for X) is not a fix.
- **Treat a prior diagnosis as a hypothesis.** Verify the claimed root cause and any "everything else is fine" claims in the code before building on them. Say what you verified and what you took on trust.
- **Build test fixtures from real data shapes.** Take them from the API response or registry the code actually consumes (for example, registry key vs display label), not from the string the code under test happens to match. A fixture shaped to fit the code can hide the bug.
- **Write the failing test first and confirm it fails for the stated reason** before changing production code.
- **Check the neighbors.** When one provider or integration breaks, compare it with the working ones (Gmail, Outlook) across definition, fields, handlers, and tests, and list every difference you find in the PR.
- **Say what you did not verify** (for example, not run in the live app) in the PR description instead of implying full coverage.

### Module review and feature contracts

- **Execution ownership:** one module — a single agent executes the change end to end. Two or more modules, or more than one agent — use the chief-of-staff workflow: brief each module, dispatch exactly one implementation delegate per module with disjoint write scope, review the observed evidence, and consolidate ([docs/CHIEF_OF_STAFF.md](./docs/CHIEF_OF_STAFF.md)). The lead keeps cross-module interface and integration files. Do not hand one delegate a multi-module brief, and do not fan out single-module work.
- **Delegate worktrees:** before the first commit in a worktree a harness created, confirm the base is contained in the branch (`git merge-base --is-ancestor <base> HEAD`; the behind-count `git rev-list --count HEAD..<base>` is 0) and that the branch name passes `.githooks/pre-commit` (auto-named `worktree-agent-<id>` branches fail it; rename first). Make this the first evidence line of each brief. Do not use `<base>..HEAD`: it counts commits ahead and returns 0 for a stale branch.
- **Scripted edits and blocked paths:** codemods, `sed` and formatters run over many files must exclude the paths the coding agent's permission rules block (credential and secret screens, stores and routes). Before the first commit, run `git diff --name-only | grep -iE 'credential|secret'` and expect no hits; restore a blocked path that changed with `git checkout <base> -- <path>`, unread, in its own commit.
- **Measurements:** a count or survey that justifies a decision needs a positive control (a known change it must detect) before "empty" or "zero" is trusted, and a check that reads an installed copy of a package does not check the candidate; run it against an archive of the branch.
- **Tier 0** (one module, no interface change): run `npm run review:module -- --staged` and resolve findings in the same session.
- **Tier 1** (two modules or one internal interface): generate one portable brief per module with `--briefs <dir>` and add one integration check.
- **Tier 2** (three or more modules, a public interface, persistence, a provider, or a new process): write and validate a feature contract with per-module packets, cross-module interface semantics, one executable integration check, and a decision log; then implement from the packets. `npm run feature:contract` checks ownership, interfaces, integration, and changed-file coverage.
- **Retrospective:** close every Tier 2 or CoS run with a framework retrospective — a scoped improvement, a doctrine change, or a recorded no-finding. A clean run is a valid result; see [docs/CHIEF_OF_STAFF.md](./docs/CHIEF_OF_STAFF.md#framework-retrospective).
- Briefs, packets, and the protocol are agent-agnostic: [docs/MODULE_REVIEW.md](./docs/MODULE_REVIEW.md) and [docs/FEATURE_CONTRACT.md](./docs/FEATURE_CONTRACT.md). Reviewers are read-only; the deterministic gate remains the merge authority.

## Contribution And Releases

See [CONTRIBUTING.md](./CONTRIBUTING.md) for the full rules. Summary:

- Trunk-based: never push to `main`; use a topic branch (`feat/…`, `fix/…`, `chore/…`, `docs/…`, `refactor/…`) and open a PR.
- Rebase merge only. Every commit that lands on `main` needs a Conventional Commit subject; the PR title is used in release notes.
- `package.json` is the semver source of truth. Nightly releases take a minor bump for 3+ `feat` commits since the previous tag, a patch bump otherwise; breaking changes are held for a human to prepare a major release. Workspace packages use standard semver.
- `.github/workflows/nightly-release.yml` prepares the version/changelog/adoption PR, dispatches CI, auto-merges only after required checks pass, and tags the merged commit. `.github/workflows/release.yml` builds and publishes through GitHub Actions/OIDC; never publish from a developer machine.
- Clock-driven checks cover code that no commit has touched: see [docs/CADENCE.md](./docs/CADENCE.md) for the weekly audit and the unattended-safe vs escalate matrix.

## Repository Conventions

- Persistent state goes through `lib/db` or `lib/stores`. Do not write ad-hoc state outside `JARELA_DB_DIR`.
- UI modules (`components/`, `hooks/`) consume `api/client.ts` and hooks; ESLint blocks imports of `lib/db`, `lib/stores`, `lib/crypto`, `lib/scheduler`, and `lib/notifications` there.
- New LLM providers need an adapter under `lib/providers/`, registration in `lib/providers/builtins.ts`, and documentation in the provider list in `docs/index.md`.
- New tools go under `lib/tools/` and register in the tool registry. Network or external-resource tools must use an explicit capability.
- Use zod schemas at API boundaries.
- `package.json` is authoritative for dependency and engine versions; update README, `AGENTS.md`, and architecture claims in the same PR when a major version changes.
- No telemetry, external analytics, or required cloud calls beyond providers the user explicitly configures.
- The bundled Gmail OAuth client routes token exchange through a Jarela-hosted Cloud Run proxy. It is used only when that optional integration is enabled; BYO client credentials or `JARELA_GOOGLE_TOKEN_PROXY` bypass it.
- Open an ADR before changing persistence schema or the data-directory layout, adding a provider, introducing another process, or adding an online-only feature.
- This repository may be OneDrive-synced. Avoid committing large binaries; `.next/` and `node_modules/` are gitignored.

## Architecture

- Architecture at a glance: [README.md](./README.md).
- C4 container, component, and sequence diagrams: [docs/ARCHITECTURE.md](./docs/ARCHITECTURE.md).
- Update both when component boundaries or external dependencies change.

## Module Guidance

Each guided module owns an `Agent.md` — the canonical reference for its patterns, anti-patterns, and testing requirements. It auto-loads when you edit that module's files; load it before implementing or reviewing work there.

| Module | Guide |
| --- | --- |
| Agent orchestration | [lib/agents/Agent.md](./lib/agents/Agent.md) |
| Bridges | [lib/bridges/Agent.md](./lib/bridges/Agent.md) |
| LLM providers | [lib/providers/Agent.md](./lib/providers/Agent.md) |
| Database | [lib/db/Agent.md](./lib/db/Agent.md) |
| Document RAG | [lib/documents/Agent.md](./lib/documents/Agent.md) |
| Embeddings | [lib/embeddings/Agent.md](./lib/embeddings/Agent.md) |
| Logging | [lib/logging/Agent.md](./lib/logging/Agent.md) |
| API routes | [app/api/Agent.md](./app/api/Agent.md) |
| Agent tools | [lib/tools/Agent.md](./lib/tools/Agent.md) |
| Components | [components/Agent.md](./components/Agent.md) |
| Hooks | [hooks/Agent.md](./hooks/Agent.md) |
| Stores | [lib/stores/Agent.md](./lib/stores/Agent.md) |
| UI helpers | [lib/ui/Agent.md](./lib/ui/Agent.md) |
| Voice | [lib/voice/Agent.md](./lib/voice/Agent.md) |
| MCP | [lib/mcp/Agent.md](./lib/mcp/Agent.md) |
| Notifications | [lib/notifications/Agent.md](./lib/notifications/Agent.md) |
| Scripts | [scripts/Agent.md](./scripts/Agent.md) |
| Tests | [tests/Agent.md](./tests/Agent.md) |

Workflow: load the owning guide → follow its patterns and avoid its anti-patterns → run `npm run review:module -- --staged`, `npm run check:impact -- --staged` (or `--worktree` before staging), and `npm run lint`; update the guide when the change moves a canonical file, invariant, or test. When code and guide disagree, decide which is authoritative — code for behavior, guide for policy — and fix both in the same change.

Guide structure, pattern lifecycle, drift audits, and the full update workflow are documented in [AGENT_MD_SYSTEM.md](./docs/AGENT_MD_SYSTEM.md).

## Documentation Validation

`npm run lint` enforces the documentation contract; the full list of gates and
what stays a reviewer judgement is in
[AGENT_MD_SYSTEM.md](./docs/AGENT_MD_SYSTEM.md#documentation-validation).

- Every module guide has loader frontmatter (`description` starting with `Use when:`, `tools`, `reasoning-effort`), resolvable links and inline paths, a Testing or Validation section, and a `## Review checks` list.
- Every `Agent.md` under a module root is declared in [scripts/check-agent-docs.mjs](./scripts/check-agent-docs.mjs) and linked from this file.
- [docs/api.md](./docs/api.md), ADR citations, and [docs/architecture-patterns.json](./docs/architecture-patterns.json) entries must resolve; direct `fetch` / `localStorage` use in `components/`, `hooks/`, and `contexts/` stays at or below [scripts/ui-data-access-baseline.json](./scripts/ui-data-access-baseline.json).
- `npm run check:impact -- --staged` maps changed module files to follow-up checks, including updating the owning guide.

Passing checks are necessary but not sufficient: reviewers also verify that examples compile, patterns reflect real implementations, anti-patterns match observed failures, and named tests exist.
