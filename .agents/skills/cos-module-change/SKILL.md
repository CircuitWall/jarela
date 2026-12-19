---
name: cos-module-change
description: "Use when: a code change spans two or more modules or changes an internal interface. The lead acts as chief of staff and dispatches exactly one implementation subagent per module with disjoint write scope."
---

# CoS Module Change

Use this skill when a code change crosses module boundaries. The lead owns the
goal, the cross-module interface, integration, and the final evidence. Each
module implementation is handled by its own subagent; one subagent never owns
two modules.

Do not use this skill for a single-module change. Execute that directly and run
`npm run review:module -- --staged` as the normal gate.

If the change touches three or more modules, a public interface, persistence, a
provider, or a new process, write the feature contract first per
[`docs/FEATURE_CONTRACT.md`](../../../docs/FEATURE_CONTRACT.md). This skill then
runs the contract's packets.

## Lead responsibilities

- Map the change to modules and owned files before dispatching anything.
- Own the overall architecture: module boundaries, cross-module interfaces,
  shared files, and integration. Each module subagent maintains that module's
  architecture within its write boundary.
- Freeze cross-module interfaces first. Interface files and integration seams
  stay with the lead unless a packet explicitly assigns one.
- Generate one portable brief per module.
- Dispatch one implementer subagent per module, with the module guide, the
  brief, and an explicit write boundary.
- Verify observed evidence from each module. A subagent's prose is not evidence.
- Run the combined gates, consolidate findings, and report residual limitations.
- Close with the framework retrospective from
  [`docs/CHIEF_OF_STAFF.md`](../../../docs/CHIEF_OF_STAFF.md#framework-retrospective).

Never commit, push, merge, publish, or widen permissions/scope on a subagent's
authority. Those remain user decisions.

## Procedure

1. **Map the change.**
   ```sh
   npm run review:module -- --json
   npm run check:impact -- --worktree
   ```
   Identify each module, its owning `Agent.md`, changed files, and the
   integration files that do not belong to a single module.

   The module gate only covers paths owned by a declared guide. If it reports
   an `unguided-source` warning for a changed file, write that module's packet
   manually from `AGENTS.md` and the relevant ADRs, and record the missing
   guide in the retrospective; an empty `modules` list is not coverage.

   **Optional design discussion.** If the request's terms map to more than one
   existing mechanism, or the change has user-visible taxonomy or interface
   consequences, run the bounded phase in
   [`docs/CHIEF_OF_STAFF.md`](../../../docs/CHIEF_OF_STAFF.md#design-discussion-optional)
   before writing briefs: two or three read-only specialists, one independent
   round, one cross-critique, one frozen decision log, and the lead decides.
   Skip it for an unambiguous change; it is not a default step.

2. **Freeze interfaces.** Write or land the shared types/contracts first. A
   later interface change is a contract change, not a silent edit by a module
   subagent. Include provided and consumed interfaces in each packet.

3. **Generate one brief per module.**
   ```sh
   npm run review:module -- --briefs <dir-outside-the-repo>
   ```
   Add the implementation packet fields the generated review brief does not
   carry:
   - objective and user-visible behavior;
   - allowed paths and explicitly forbidden paths;
   - provided/consumed interfaces;
   - acceptance commands with exact expected evidence;
   - required tests and docs;
   - "do not commit, push, install, or edit outside the allowed paths";
   - report format: changed files plus command, exit code, and relevant output.

4. **Dispatch one implementer per module.** Give each subagent only its packet,
   its `Agent.md`, and the relevant diff context. Run modules in parallel only
   when their write scopes are disjoint and their interfaces are frozen;
   otherwise sequence them. Do not hand one subagent a multi-module brief.

5. **Verify each module.** Require observed evidence:
   - the exact changed-file list;
   - each acceptance command's exit code and relevant output;
   - focused tests for the module;
   - any skipped validation named as a limitation.

   Reject "done" or "tests pass" without command output. If a subagent stalls
   on a permission denial, stop it; do not retry alternate spellings.

6. **Integrate.** The lead applies cross-module wiring and resolves seams.
   Then run the combined gates:
   ```sh
   npx tsc --noEmit
   npm run lint
   npm run review:module
   npm run check:impact -- --worktree
   ```
   Run focused tests per module and any integration test named in the brief.

7. **Consolidate and retrospect.** Report per-module evidence, combined gate
   results, and residual unknowns. Record one retrospective outcome: a scoped
   framework improvement, a doctrine change, or an explicit no-finding.

## Review phase

The deterministic module gate is the merge authority. Do not invoke the full
built-in `code-review` fan-out by default; it is a separate review tool, not
the change orchestrator. If the user asks for an independent review, dispatch
one read-only reviewer per module brief and keep the same evidence rules. The
lead must not review its own integration claims as if they were verified.

## Without subagents

If the host cannot dispatch subagents, run the packets sequentially in the
same context with the same write boundaries and evidence requirements. State
that the work was sequential; do not claim per-module independent execution.
