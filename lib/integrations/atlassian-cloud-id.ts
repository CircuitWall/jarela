// Atlassian Cloud IDs are UUIDs. The Cloud ID field only matters for scoped
// API tokens, which must go through the api.atlassian.com gateway; an unscoped
// API token uses the site URL and must leave it empty. Anything that is not a
// UUID can never address a site, so it is rejected early with an actionable
// message instead of surfacing later as a bare gateway 404.
//
// No imports: this is shared by the integrations store and the health probe.

const CLOUD_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isAtlassianCloudId(value: string): boolean {
  return CLOUD_ID_PATTERN.test(value.trim());
}

/** Message for a saved Cloud ID that is not a UUID. The value is shortened, not hidden. */
export function invalidCloudIdMessage(value: string): string {
  const shown = value.trim().length > 40 ? `${value.trim().slice(0, 40)}…` : value.trim();
  return (
    `Cloud ID "${shown}" is not a valid Atlassian Cloud ID. It is a UUID such as ` +
    "1324a887-45db-1bf4-1e99-ef0ff456d421; open https://<your-site>.atlassian.net/_edge/tenant_info to find it. " +
    "Leave Cloud ID empty unless you use a scoped API token."
  );
}
