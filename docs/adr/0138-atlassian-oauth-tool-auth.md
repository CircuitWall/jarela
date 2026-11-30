# 0138 – Atlassian tools authenticate via OAuth Bearer tokens or a PAT, resolved through one bridge

- Status: accepted
- Date: 2026-11-30

## Context

The "Connect Atlassian" OAuth 2.0 (3-legged) flow (PR #1019, #1038) stores
`client_id` / `client_secret` / `refresh_token` / `cloud_id` in the encrypted
integrations store, but `@circuitwall/atlassian-langchain` only ever sent
`Basic email:apiToken`. An OAuth-only connection left the jira/confluence
tools "not configured": connect worked, tokens were stored, tools never used
them. The API-token path (an Atlassian API token used as a Basic credential —
the PAT equivalent for Atlassian Cloud) and OAuth are the two supported
authentication modes; there is no third.

Two viable designs:

1. **Refresh inside the package.** The package would grow an OAuth client
   (token endpoint, client secret handling, caching). Duplicates
   `lib/integrations/atlassian-oauth.ts`, puts client secrets in a published
   npm artifact, and couples the package to Atlassian's token API.
2. **Bearer injection at the package boundary, refresh in the host.** The
   package accepts an optional `accessToken` on `AtlassianAuth` and sends
   `Bearer`; the host (`lib/tools/packages/default-packages/atlassian.ts`)
   refreshes via the existing cached helper and hands over the token.

## Decision

Option 2.

- `packages/atlassian-langchain`: `AtlassianAuth` gains optional
  `accessToken`; `authHeader()` emits `Bearer` when set, `Basic` otherwise.
  `email`/`apiToken` become optional (required unless `accessToken` is set —
  `resolveAuth()` validates the shape). Resolvers may be async;
  `resolveAuth()` awaits them. When `url` is unset but `cloudId` is known,
  requests route through the `api.atlassian.com/ex/{jira|confluence}`
  gateway. Package version 2.1.0 (minor: additive, optional fields).
- `lib/tools/packages/langchain-package.ts`: `AuthBridge` gains an optional
  async `resolveStoreAuth(raw)` fallback. Resolution order is
  env → `mapStoreFields` (PAT) → `resolveStoreAuth` (OAuth) → not-configured
  error; resolver errors propagate instead of the not-configured message.
- `lib/tools/packages/default-packages/atlassian.ts`:
  `resolveAtlassianOAuthStoreAuth` refreshes the stored token via
  `getAtlassianAccessToken` and returns `{ url?, accessToken, cloudId? }`.
- `app/api/v1/integrations/atlassian/oauth/callback/route.ts` also persists
  the site `url` from accessible-resources (rows written before this change
  still work through the cloudId gateway fallback).
- `resolvePackageAuth` resolvers may return a promise; all consumers
  (`lib/health/probes.ts`, `lib/documents/remote/*`) await the result.
  The Atlassian probe sends `Bearer` for OAuth connections.

## Consequences

- Both auth modes converge on the same tools: env/PAT → Basic, Connect
  Atlassian → Bearer. No third mode exists.
- The published package stays free of OAuth client logic; token refresh,
  secret storage, and consent remain host responsibilities.
- Async resolvers propagate to `lib/documents/remote/*` indexers and the
  health probe — an expired refresh token now surfaces as a probe/auth
  error instead of a silent not-configured state.
- Consumers of `@circuitwall/atlassian-langchain` outside this repo can
  adopt Bearer auth without publishing changes; npm releases continue via
  the tag-driven workflow (Trusted Publisher, ADR-0121).
