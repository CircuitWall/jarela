# Changelog

All notable changes to `@circuitwall/atlassian-langchain` are documented here.
This project follows [Semantic Versioning](https://semver.org/spec/v2.0.0.html)
and [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

## [Unreleased]

## [2.1.0] - 2026-11-30

### Added

- OAuth 2.0 (3-legged) auth: `AtlassianAuth` accepts an `accessToken` that is
  sent as a `Bearer` header instead of the `email` + `apiToken` Basic pair.
- Auth resolvers may now be async; `resolveAuth()` awaits them.
- When `url` is unset but `cloudId` is known, requests route through the
  `api.atlassian.com/ex/{jira|confluence}` gateway.

## [2.0.0] - 2026-10-25

### Changed

- Require Node 24.15.0+ on Node 24.x or Node 26.0.0+, and build for Node 24.
  This drops support for Node 20 and is a breaking runtime requirement.

## [1.0.1] - 2026-10-08

### Fixed

- `confluence_get_page` now fetches storage and rendered view bodies with
  separate valid Confluence v2 `body-format` requests.
- `jira_update_issue` and `jira_create_issue` now auto-wrap a plain string
  (or array of strings) as `{value: "..."}` for option-type custom fields
  (single/multi-select) instead of passing it through verbatim — Jira Cloud
  rejects a bare string for those with "Specify a valid 'id' or 'name'".
- `jiraUpdateIssueTool` is now exported by name from the package entry
  point, matching every other write tool (it was only reachable via the
  `jiraWriteTools` array before).

## [1.41.7] - 2026-09-21

### Fixed

- `jira_update_issue` and `jira_create_issue` now auto-wrap plain strings (or
  arrays of strings) as `{value: "..."}` for option-type custom fields.
- `jiraUpdateIssueTool` is exported by name from the package entry point.

## [1.0.0] — 2026-06-13

### Changed

- **Promoted to 1.0.0.** The public surface (tool list, `setAuthResolver`
  hook, `atlassianFetch` escape hatch, capability arrays, pure helpers)
  has been stable since `0.1.0` and is now consumed directly by Jarela
  itself (the wrapper file in `lib/tools/atlassian.ts` was removed in
  Jarela 1.9.0). Bumping the major signals API stability — no source
  changes, no breaking changes, semver-major bump only.

## [0.1.0] — 2026-06-13

### Added

- Initial release. Extracted from
  [Jarela](https://github.com/CircuitWall/jarela)'s `lib/tools/atlassian.ts`.
- 64 LangChain tools covering Jira Cloud and Confluence Cloud:
  - **Jira (42 tools)**: issue CRUD, JQL search, transitions, comments,
    attachments, worklogs, changelog, links (issue + remote), boards, sprints
    (CRUD + move + rank), backlog, projects, versions, components,
    create-meta + custom-field resolution.
  - **Confluence (22 tools)**: page CRUD, page-by-title, children, ancestors,
    space listing, CQL search, comments CRUD, attachments (list + upload +
    download + delete), labels (add + remove + list), page move.
- `setAuthResolver()` for plugging in your own credential provider.
- Default env-var resolver (`ATLASSIAN_URL` / `ATLASSIAN_EMAIL` /
  `ATLASSIAN_API_TOKEN`) when no resolver is set.
- Pure helpers exported for reuse: `confluenceTextToStorage`,
  `parseV2NextCursor`, `resolveCustomFieldNames`, `extractFieldValue`,
  `validateSprintTransition`.
- Lower-level `atlassianFetch(auth, path, init)` for callers that need to
  hit endpoints not yet wrapped as tools.
- Read/write/execute capability arrays
  (`atlassianReadTools`, `atlassianWriteTools`, `atlassianExecuteTools`)
  for agents that want to gate by capability.

[0.1.0]: https://github.com/CircuitWall/jarela/releases/tag/atlassian-langchain-v0.1.0
[1.0.0]: https://github.com/CircuitWall/jarela/releases/tag/atlassian-langchain-v1.0.0
