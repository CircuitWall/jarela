---
description: "Use when: implementing, fixing, or testing React components in components/"
tools: [read, edit, search, execute]
reasoning-effort: high
---

# Components module guidance

Follow [AGENTS.md](../AGENTS.md) and the
[UI hook specification](../docs/ui-hook-api.md). Components are domain UI: they
consume API contracts and browser state, and never own persistence.

## Boundary

Components may import `@/api/client` and `@/api/types`, hooks, contexts,
`@/lib/ui` browser helpers, pure `@/lib/utils` functions, and read-only domain
helpers (for example recall policy, env schema, dashboard sorting). Representative
composition: [AgentsPanel.tsx](./agents/AgentsPanel.tsx),
[ChatView.tsx](./chat/ChatView.tsx), [AppShell.tsx](./layout/AppShell.tsx).

Do not import `lib/db`, `lib/stores`, `lib/crypto`, `lib/scheduler`,
`lib/notifications`, or app route modules. ESLint enforces those server-only
restrictions for `components/` and `hooks/`. Persistence and
provider/authorization work stay server-owned; the credential editor keeps form
state in `hooks/useIntegrationCredential.ts` and authorization sessions in
`hooks/useIntegrationOAuth.ts`, while
[IntegrationCard.tsx](./credentials/IntegrationCard.tsx) only composes views.

## Standard patterns

### 1. Panel shell and header

Every panel composes [PanelHeader.tsx](./ui/PanelHeader.tsx) with
`PanelHeader`/`HeaderAction`, the shared workspace tokens, and `data-deep-link-id`
for deep links. Do not hand-roll page gutters or docked widths; the
workspace-layout pattern is recorded in
[architecture-patterns.json](../docs/architecture-patterns.json).

Canonical: [AgentsPanel.tsx](./agents/AgentsPanel.tsx),
[DocumentsPanel.tsx](./documents/DocumentsPanel.tsx). Test:
[shared-config-ui.test.tsx](./ui/shared-config-ui.test.tsx) and the layout e2e
spec.

### 2. Controller hook beside the view

Private controllers own loading, mutations, feedback, and resource lifetimes;
views destructure the controller and render sections. This is the ownership rule
from [ARCHITECTURE.md](../docs/ARCHITECTURE.md).

Canonical: [useDocumentsPanel.ts](./documents/useDocumentsPanel.ts) +
[DocumentsPanel.tsx](./documents/DocumentsPanel.tsx);
[useRuntimeEnvSettings.ts](./env/useRuntimeEnvSettings.ts) +
[EnvVarsPanel.tsx](./env/EnvVarsPanel.tsx);
[useModelEditorForm.ts](./models/model-editor/useModelEditorForm.ts) +
[ModelEditor.tsx](./models/ModelEditor.tsx);
[useNotificationSettings.ts](./settings/useNotificationSettings.ts) +
[NotificationSettingsPanel.tsx](./settings/NotificationSettingsPanel.tsx).

### 3. API client with visible failure feedback

Call the typed client, not `fetch`. Surface errors through `errorMessage` and
the shared toast/notice primitives; keep a retry path. Canonical error shape:
[client.ts](../api/client.ts) throws `Error` carrying status and `body.error`.

Representative: [useDocumentsPanel.ts](./documents/useDocumentsPanel.ts),
[MCPPanel.tsx](./mcp/MCPPanel.tsx), [useDashboardData.ts](./dashboard/useDashboardData.ts).

### 4. Explicit loading, empty, error, and success states

Render all four. Use [useListState.ts](../hooks/useListState.ts) for list CRUD
and [PanelMessage.tsx](./ui/PanelMessage.tsx) or [Notice.tsx](./ui/Notice.tsx)
for feedback. Do not render an empty collection when the request failed.

Canonical: [AgentsPanel.tsx](./agents/AgentsPanel.tsx),
[MCPPanel.tsx](./mcp/MCPPanel.tsx),
[WatchersSection.tsx](./scheduled-tasks/WatchersSection.tsx).

### 5. Shared dialog contract

Use [Dialog.tsx](./ui/Dialog.tsx) and [DialogFooter.tsx](./ui/DialogFooter.tsx):
portal, topmost-Escape stack, scroll lock, backdrop press/release, pinned
header/footer, `role="dialog"` and `aria-modal`. Editors guard close through
`hooks/useDismissGuard.ts`; footer status uses `role="status"`/`role="alert"` by
severity.

Test: [dialog-contract.test.tsx](./ui/dialog-contract.test.tsx).

### 6. Shared primitives and class conventions

Check [components/ui/](./ui/) first; [section 9](#9-reuse-ladder-and-promotion)
maps common needs to primitives. Conditional classes are template literals over
semantic tokens from [app/globals.css](../app/globals.css); there is no
`clsx`/`cn` helper.

Actions and checkboxes go through [Button.tsx](./ui/Button.tsx) and
[Checkbox.tsx](./ui/Checkbox.tsx), not a hand-styled `<button>` or
`<label><input type="checkbox">`. Pick a `variant` (`primary`, `secondary`,
`ghost`, `muted`, `link`, `danger`, `dangerGhost`, `success`) and a `size`
(`xs`, `sm`, `md`, `lg`, `icon`, `bare`); pass only layout classes (`ml-auto`,
`shrink-0`) in `className`. Do not define a per-file `*_BUTTON` class constant.
A control that is really a list row, card, pill or status tint may stay a plain
element; a new look that several call sites need becomes a variant, with a test
in [Button.test.tsx](./ui/Button.test.tsx).

### 7. Client boundary and accessibility

Client components start with `"use client"` on line 1; presentational leaves may
omit it. Use `lucide-react` icons at 12–16px, marked `aria-hidden` or inside a
labelled button. Prefer `getByRole`/`getByLabel` contract points over test ids.
`memo` is reserved for hot chat rows; do not memoize by default.

### 8. Design language: semantic tokens and fixed scales

The visual system is defined once in [app/globals.css](../app/globals.css). Apply
it; never restyle around it.

- **Color:** use semantic utilities only — `surface`, `surface-2`, `surface-3`,
  `border`, `fg`, `fg-muted`, `fg-subtle`, `fg-faint`, `accent`,
  `accent-hover`. They carry the light/dark palettes and contrast targets.
  Never add hex values, arbitrary palette classes, or per-component theme
  overrides. The `danger` variant's rose classes in
  [Button.tsx](./ui/Button.tsx) are the reviewed exception.
- **Type:** `text-xs` for compact metadata, `text-sm` for body and controls;
  signal emphasis with `font-medium` and `text-fg` instead of inventing display
  sizes inside panels.
- **Shape:** use the softened `rounded-xs` through `rounded-2xl` scale. No
  arbitrary `rounded-[…]` values.
- **Space and layout:** use Tailwind's 4px spacing steps and the workspace
  variables (`--workspace-gutter`, `--workspace-content-max-width`,
  `--workspace-navigation-width`, `--workspace-agents-width`) through the shell
  classes. Do not add magic pixel margins or a second page gutter.
- **Interaction:** every interactive element needs a visible focus ring
  (`focus-visible:ring-1 focus-visible:ring-accent`) and disabled semantics
  (`disabled:opacity-50 disabled:cursor-not-allowed`). Use the global 160ms
  transition rather than per-component durations.
- **Motion:** respect reduced motion
  ([useReducedMotion.ts](../hooks/useReducedMotion.ts)); animation is feedback,
  not decoration.
- **Icons:** `lucide-react` at 12–16px, `aria-hidden` when decorative, or inside
  a control with an accessible name. Icons inherit text tokens; they never
  introduce color of their own.

### 9. Reuse ladder and promotion

Reuse is the default. A new `<button>`, `<input>`, checkbox, `<label>` with a
title, avatar, badge, alert paragraph, or overlay in a domain folder needs a
stated reason. Before writing markup, search for what already exists:

```bash
ls components/ui/*.tsx | grep -v test
git grep -nE '<button|type="checkbox"|role="(alert|status)"' -- components ':!components/ui' ':!*.test.tsx'
```

The second command lists today's hand-written elements. Those are mostly
list rows, pills, tints, and credential screens that predate the primitives;
they are debt, not precedent. Do not copy one into a new file.

Walk this ladder and stop at the first match:

1. **Existing primitive** in [components/ui/](./ui/) — import it directly by
   file path (`@/components/ui/Button`); there is no barrel file.
2. **Existing composition** — for example [PanelHeader.tsx](./ui/PanelHeader.tsx),
   [Dialog.tsx](./ui/Dialog.tsx), [SettingsCard.tsx](./ui/SettingsCard.tsx),
   [TextField.tsx](./ui/TextField.tsx).
3. **Near match: extend it.** If a primitive almost fits, add a variant, size,
   or slot to it, add a case to its test, and move the call sites that
   hand-roll the same look onto it in the same change. Do not build a sibling.
4. **Private component** in the owning domain folder, used once.
5. **Promote to `components/ui/`** on the second independent consumer, with a
   co-located test, a semantic name, and a row in the table below.

Rules:

- **Composition over variants.** Prefer children/slots and small wrappers to
  boolean props. Add a variant only when the visuals are a closed set, as with
  `ButtonVariant` and `ButtonSize`.
- **Extend, do not fork.** If a primitive needs a different look, extend its
  variant or class map; do not create a parallel implementation with its own
  focus, disabled, and theme handling. Five separate avatar implementations
  and per-file `*_BUTTON` class constants are the counterexamples this rule
  replaced.
- **A look that two call sites need is a variant, not a constant.** Do not
  define a class-string constant to style an element a primitive already
  covers. Callers pass layout classes only (`ml-auto`, `shrink-0`), never
  colors, padding, or radius.
- **Move the siblings.** When you extend or add a primitive, search for the
  hand-written copies in the area you are editing and move them in the same
  change. If there are more than about ten, move the ones in the files you
  touch and list the rest in the PR.
- **One owner per decision.** Token values live in
  [app/globals.css](../app/globals.css), primitive class maps in
  [components/ui/](./ui/), and domain status→tone mappings in shared helpers —
  not copied per call site.
- **Props follow the module contract.** Extend native element props, forward
  refs for primitives, use `onX` callbacks, and reserve past-tense
  `onChanged`/`onSaved` for post-success notification.

Common mappings:

| Need | Use | Do not |
| --- | --- | --- |
| Single-line or multiline text | [TextField.tsx](./ui/TextField.tsx) `TextInput`/`TextArea`; [MarkdownTextarea.tsx](./ui/MarkdownTextarea.tsx) for markdown | raw inputs with custom classes |
| Action | [Button.tsx](./ui/Button.tsx) (variant + size) | a hand-styled `<button>` or a `*_BUTTON` class constant |
| Checkbox | [Checkbox.tsx](./ui/Checkbox.tsx) | `<label><input type="checkbox">` |
| Titled form control | [Field.tsx](./ui/Field.tsx) around a `TextInput`, `Select`, or `TextArea` | a `<label>` plus a styled `<span>` title |
| Agent or user picture | [Avatar.tsx](./ui/Avatar.tsx) `AgentAvatar`/`UserAvatar` | a per-panel initials circle |
| Dropdown | [Select.tsx](./ui/Select.tsx) | a restyled native select |
| Panel title and actions | [PanelHeader.tsx](./ui/PanelHeader.tsx) `PanelHeader`/`HeaderAction` | local header markup |
| Collapsible settings group | [SettingsCard.tsx](./ui/SettingsCard.tsx) `SettingsGroup`/`SettingsCard` | one-off bordered boxes |
| Tabs | [SubTabBar.tsx](./ui/SubTabBar.tsx) | a custom tab list |
| Status | [Badge.tsx](./ui/Badge.tsx), [StatusDot.tsx](./ui/StatusDot.tsx) | colored text |
| Inline or panel feedback | [InlineMessage.tsx](./ui/InlineMessage.tsx) for one line under a control, [Notice.tsx](./ui/Notice.tsx) for a boxed banner, [PanelMessage.tsx](./ui/PanelMessage.tsx) for a loading or empty line | a hand-colored `<p role="alert">` or ad-hoc alert divs |
| Confirmation | `confirmAction()` + [ConfirmHost.tsx](./ui/ConfirmHost.tsx) | `window.confirm` |
| Dialog or editor overlay | [Dialog.tsx](./ui/Dialog.tsx) + [DialogFooter.tsx](./ui/DialogFooter.tsx) | a new portal |
| Sticky footer actions | [StickyActionBar.tsx](./ui/StickyActionBar.tsx) | a fixed-position bar |
| Label/value metadata | [MetaRow.tsx](./ui/MetaRow.tsx) | repeated definition lists |

### 10. Feedback, confirmation, and destructive actions

- Use [ConfirmHost.tsx](./ui/ConfirmHost.tsx) through `confirmAction()` from
  [lib/ui/confirm.ts](../lib/ui/confirm.ts). Do not add `window.confirm`,
  `alert`, or a second modal confirmation path. Destructive confirmations use
  the `danger` variant and focus Cancel first.
- A one-line problem or status under a control uses
  [InlineMessage.tsx](./ui/InlineMessage.tsx) (errors keep `role="alert"`); a
  boxed banner uses [Notice.tsx](./ui/Notice.tsx); panel-level loading,
  empty, and error states use [PanelMessage.tsx](./ui/PanelMessage.tsx);
  transient success uses the shared toaster. Do not hand-roll alert markup.
- Error toasts keep the human-facing title and summary visible and put
  diagnostics behind the `Read more` / `Show less` disclosure in
  [Toaster.tsx](./ui/Toaster.tsx); repeated identical failures aggregate on one
  toast with a `×N` occurrence count instead of stacking, and toggling details
  must not navigate or dismiss the toast.
- An error toast carrying a `requestId` exposes an `Open logs` action in its
  expanded details. It navigates to Settings > Logs, hands the request ID to
  the shared [log-focus.ts](../lib/ui/log-focus.ts) store, and dismisses the
  toast without triggering the toast's open/agent-navigation path.
  [LogsPanel.tsx](./logs/LogsPanel.tsx) consumes any pending focus on mount and
  subscribes to live updates, applying the query to its grep filter and
  resuming streaming when paused.
- While a mutation is pending, disable the trigger, keep the draft, and show the
  failure next to the action. A 200 response with `ok: false` is a failure for
  the UI.
- Destructive actions name the object and the consequence. Offer a restore path
  when the API supports undo; otherwise make the consequence explicit before
  the request.

## Anti-patterns

- **Direct `fetch`** — some components still call endpoints that are absent
  from the typed client (voice/TTS, redaction, health, update, authoring). This
  is known debt, not a pattern; add the endpoint to `api/client.ts` when
  touching one of these flows. `npm run ui-data:check` ratchets the baseline so
  new direct calls fail lint.
- **Direct `localStorage`** — route browser-only preferences through
  `lib/ui/browser-store.ts`, including theme and experience mode in
  `contexts/`; the UI data-access ratchet treats direct calls as new debt.
  Durable preferences belong in stores.
- **Duplicating shared logic** — reuse the existing shared helper instead of
  adding a copy: the avatar gradient lives in
  [agentGradient.ts](./ui/agentGradient.ts), wizard blocks in
  [StepParts.tsx](./setup/wizard/StepParts.tsx), task-card parts in
  [card-parts.tsx](./scheduled-tasks/card-parts.tsx), env setting rows in
  [EnvSettingRow.tsx](./env/EnvSettingRow.tsx), and skill-runner fields in
  [runner-shared.ts](./skills/runner-shared.ts) (ADR-0145).
- **Oversized components** — chat transcripts
  ([MessageList.tsx](./chat/MessageList.tsx),
  [MessageBubble.tsx](./chat/MessageBubble.tsx),
  [ToolList.tsx](./chat/ToolList.tsx)) and several editors exceed the
  function-body ratchet's intent. Split along controller/view or section
  boundaries, not arbitrary line counts.
- **One-off overlays or dialog markup** — use the shared Dialog; only
  `components/ui/Dialog.tsx` and `components/ui/ServerStatus.tsx` may portal.
- **Rendering custom colors instead of tokens** — check the semantic token set
  before adding hex values or arbitrary Tailwind palette classes.
- **Expanding the chat coupling surface** — `ChatView`, `useSSE`, and the chat
  queue still use refs and render-order bridges. Do not add new public methods
  or mirrored refs; split transport, content, and activity responsibilities in
  small steps instead.
- **Forking a primitive** — a local button, field, checkbox, avatar, dialog, or
  card duplicates focus, disabled, and theme behavior and drifts on the next
  change. Extend the shared primitive instead (ladder step 3).
- **Hand-styled elements and style constants** — a raw `<button>`,
  `<input type="checkbox">`, or title-plus-control `<label>` with its own color
  and padding classes, or a `const X_BUTTON = "..."` shared inside one file.
  Nine such constants remain (`git grep -nE "^const [A-Z_]*(BUTTON|BTN)"
  components`); treat them as debt to remove, not a pattern to follow.
- **Variant explosion** — boolean props or free-form `className` colors added
  to dodge a variant. Add a named variant to the closed set, or compose with
  children.
- **Ad-hoc design values** — arbitrary colors, radii, spacing, shadows, or
  animation durations bypass the token contract and its contrast targets.
- **A second confirmation system** — local confirm state, `window.confirm`, or
  a bespoke modal instead of `confirmAction()` fragments dismissal and focus
  behavior.
- **Duplicated status logic** — repeating the same badge/tone/label mapping in
  several components; move it to a shared helper or derive it in the
  controller.

## File map

| Area | Contents |
| --- | --- |
| [layout/](./layout/) | App shell, menu, agent switcher |
| [ui/](./ui/) | Shared primitives and their contract tests; top-status banners compose in [TopStatusBanners.tsx](./ui/TopStatusBanners.tsx), including the health-driven stale-build [BuildMismatchBanner.tsx](./ui/BuildMismatchBanner.tsx). PWA notification status row [NotificationStatus.tsx](./ui/NotificationStatus.tsx) consumes the push hook (ADR-0154); install is browser-driven |
| [chat/](./chat/) | Chat transcript, composer, controllers, helpers. The composer's explicit-model media preflight in [useChatSubmitHandlers.ts](./chat/useChatSubmitHandlers.ts) keeps attachments and blocks/confirms before POST; the server gate remains authoritative. |
| [agents/](./agents/), [models/](./models/), [tools/](./tools/) | Configuration panels and editors; [tools/ImageModelSetting.tsx](./tools/ImageModelSetting.tsx) selects the global image backend/model from the capability catalog and saves the pair through the typed env client; [models/model-editor/TuningFields.tsx](./models/model-editor/TuningFields.tsx) edits workload tags (capability/speed tags stay automatic) |
| [dashboard/](./dashboard/), [documents/](./documents/), [memory/](./memory/) | Domain panels and data controllers |
| [credentials/](./credentials/), [integrations/](./integrations/), [mcp/](./mcp/) | Credential and integration surfaces |
| [skills/](./skills/), [proposals/](./proposals/), [scheduled-tasks/](./scheduled-tasks/), [triggers/](./triggers/) | Workflow and automation surfaces; [ScheduledTasksPanel.tsx](./scheduled-tasks/ScheduledTasksPanel.tsx) task cards surface retry state (`attempt_count` / `last_error`) from the scheduled-task API |
| [setup/](./setup/), [profile/](./profile/), [settings/](./settings/), [env/](./env/) | Onboarding and settings; [SettingsPanel.tsx](./settings/SettingsPanel.tsx) renders the everyday tabs (including the Notifications universal quiet-hours editor [NotificationSettingsPanel.tsx](./settings/NotificationSettingsPanel.tsx)), while Full mode exposes [settings-subs.ts](./settings/settings-subs.ts) advanced destinations in the main navigation's Advanced group and routes them to the same panel. Validation: [SettingsPanel.test.tsx](./settings/SettingsPanel.test.tsx), [MenuPanel.test.tsx](./layout/MenuPanel.test.tsx), and [settings-tiers.spec.ts](../tests/e2e/settings-tiers.spec.ts) |
| [harness/](./harness/), [bridges/](./bridges/), [logs/](./logs/) | Runtime and integration surfaces; the bridges panel and editor share connection state through [StatusPill.tsx](./bridges/StatusPill.tsx) |

Naming: PascalCase `.tsx` for components, lowercase modules for helpers,
kebab-case subdirectories (`components/agents/agent-editor/`,
`components/models/model-editor/`, `components/setup/wizard/`). Named
exports only; no default exports. Props are inline objects or `Props`/`XProps`
interfaces; callbacks use `onX`, with past-tense `onChanged`/`onSaved` for
post-success notification.

## Testing requirements

- Co-located tests: `components/**/*.test.tsx` or a `.test.ts` sibling. Add
  `// @vitest-environment jsdom` on line 1 unless the file is pure logic.
- Query by role/label; assert user-visible behavior, not class names or internal
  state. Use `findBy*`/`waitFor` for async transitions.
- Mock `@/api/client` with `vi.hoisted` + `vi.mock`, or stub `fetch` with
  `vi.stubGlobal`; never hit the network.
- Cover loading, empty, error, and success states, plus dialog dismissal and
  keyboard behavior when the component owns an overlay.
- For design-language changes, verify light/dark and keyboard/focus behavior;
  assert roles, labels, and visible feedback, not palette classes or computed
  styles.
- Run the focused component test, `npx tsc --noEmit`, and `npm run lint`.
  `npm run lint:complexity` rejects new oversized function bodies.

## Review checks

- [ ] Root workflow followed: tier classified from every module touched, chief-of-staff workflow used when two or more modules change, and each `npm run check:impact` follow-up done or recorded (see Module review and feature contracts in AGENTS.md).
- [ ] No persistence/server imports and no new direct `fetch`.
- [ ] Controller owns async work; view stays presentational.
- [ ] All four states render, including failed requests.
- [ ] No new hand-written control: `git diff -U0 origin/main -- components ':!components/ui' ':!*.test.tsx' | grep -E '^\+.*(<button|type="checkbox"|role="(alert|status)")'` is empty, or each hit is a list row, pill, or status tint and the PR says so.
- [ ] A near-match was handled by extending the primitive (variant, size, or slot) with a test case, not by a new sibling or a class constant, and the matching call sites were moved in the same change.
- [ ] A new `components/ui/` primitive has two consumers, a co-located test, and a row in the section 9 table.
- [ ] Shared Dialog/panel/header/Button/Checkbox/Field/InlineMessage/Avatar primitives reused; no forked primitives or per-file button class constants.
- [ ] Colors, radius, spacing, focus, and motion come from tokens.
- [ ] Destructive flows use `confirmAction()` and name the consequence.
- [ ] Accessibility roles and labels are present for new controls.

## Frontier

- **Lazy setup-guide chunks** ([IntegrationSetupGuides.tsx](./credentials/IntegrationSetupGuides.tsx)):
  one implementation of dynamic loading with a status fallback.
- **`state`/`commands` constructor adapters**
  ([IntegrationCard.tsx](./credentials/IntegrationCard.tsx)): one
  implementation of the hook-spec adapter; promote when a second component
  needs it.
- **Cross-panel `CustomEvent` bus**
  ([AddCredentialDialog.tsx](./credentials/AddCredentialDialog.tsx),
  [EnvSync.tsx](./integrations/EnvSync.tsx)): most dispatch lives in hooks; a
  second component-level dispatcher should reuse the hook helper instead of
  inventing a new event name.
- **`inert` collapsed content** ([SettingsCard.tsx](./ui/SettingsCard.tsx)):
  one implementation; check browser support before standardizing.
