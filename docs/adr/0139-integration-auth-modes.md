# 0139 – Integrations declare auth modes; the card selects one and requirements follow it

- Status: accepted (design approved by the maintainer in-session, 2026-12-01; implementation requested in the same session)
- Date: 2026-12-01

## Context

ADR-0138 settled that Atlassian has exactly two authentication modes: an API
token (sent as `Basic`) and OAuth ("Connect Atlassian", sent as `Bearer`).
The integration card does not model that. It renders one flat field list, and
each field carries a single `required` flag that really means "required for the
API-token mode":

- An OAuth-connected user cannot save the card. `saveIntegration` rejects an
  empty required field, and `email` and `api_token` stay empty after Connect.
  Label edits, site changes and "set default" all fail.
- Where the credential's `auth_method` comes from is guessed in two places. The
  server (`deriveAuthMethod`) and the browser (`useIntegrationCredential`) both
  treat "has `client_id` and `client_secret` fields" as `oauth`. Once Atlassian
  gained those fields, every API-token save was labelled `oauth`.
- A "make everything optional" change would let API-token users save an
  incomplete setup that only fails later, when a tool runs.

The question: how should an integration with more than one way to authenticate
describe that, so the card and the save path agree on what is required?

## Considered options

1. **Keep flat fields; exempt API-token fields when a refresh token exists.**
   Small, but the rule is hidden: nothing in the card says why Save works
   sometimes, and it infers intent from stored data.
2. **Make `url`, `email` and `api_token` optional.** Fixes OAuth-only users and
   weakens API-token validation for everyone.
3. **Declare `auth_modes` on the definition; the user picks a mode and the
   required set follows it.** Explicit, testable, and matches ADR-0138.
4. **Split Atlassian into two integrations, one per mode.** Two cards for one
   provider, and the tool bridge resolves credentials by a single
   `integrationId`.

## Decision

Option 3.

- **Definition.** `IntegrationDefinition` gains an optional
  `auth_modes: IntegrationAuthMode[]`, where
  `IntegrationAuthMode = { id: "api_key" | "oauth"; label: string; fields: string[]; required: string[] }`.
  `fields` stays the flat superset, and each field's `required` flag is kept as
  the API-token default, so clients that do not know about modes behave as
  before. Only `atlassian` declares modes in this change. Gmail, Outlook and
  every other integration are unchanged.
  - `api_key`: fields `url`, `email`, `api_token`, `cloud_id`; required `url`,
    `email`, `api_token`.
  - `oauth`: fields `client_id`, `client_secret`, `refresh_token`, `url`,
    `cloud_id`; required `client_id`, `client_secret`. `refresh_token`, `url` and
    `cloud_id` are written by the OAuth callback.
- **Selection.** `PUT /api/v1/integrations/{name}` accepts an optional query
  parameter `auth_method=api_key|oauth`. The body is unchanged, so a field can
  never collide with the selector. An unknown mode for the definition is a 400.
  When the parameter is absent the mode is inferred, in order: the existing
  default credential's `auth_method`, then `oauth` if a `refresh_token` is
  saved, then the first declared mode.
- **Validation.** For a definition with modes, the required set is the selected
  mode's `required`. Fields outside the selected mode are neither required nor
  modified, so switching modes never destroys the other mode's saved values.
  The stored `auth_method` is the selected mode. Definitions without modes keep
  today's rules, including the `client_id` and `client_secret` rule for
  `auth_method`.
- **Browser.** The card shows a mode picker only when the definition has
  `auth_modes`. It renders that mode's fields and required markers, shows
  "Connect <Provider>" only in the OAuth mode, and sends the selected mode on
  save. The hook's client-side `auth_method` guess is replaced by the selected
  mode for definitions with modes. The initial mode comes from the credential's
  `auth_method`, else the same inference as above.
- **Not changed.** Credential resolution order for tools (env, then API token,
  then OAuth, ADR-0138), the OAuth start and callback routes, and the absence of
  server-side required-field validation for named credentials.

## Consequences

- An OAuth-connected user can save the card; an API-token user is still
  required to provide the same three fields.
- `auth_method` is what the user chose, not a guess, in both the default and
  named-credential paths. The #1076 params-based `deriveAuthMethod` heuristic is
  removed for modal definitions.
- The change is additive: old clients ignore `auth_modes`, and existing rows
  infer their mode, so there is no migration and no schema change.
- If both an API token and OAuth tokens are saved, tools still use the API
  token first (ADR-0138 precedence). The mode picker does not change that, so a
  user who switches to OAuth while an API token remains saved still sends
  `Basic`. Making resolution follow the selected mode, or warning in the card,
  is deferred.
- Other integrations with several auth methods can opt in by declaring modes;
  nothing forces them to.
