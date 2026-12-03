const CLOUD_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isAtlassianCloudId(value: string): boolean {
  return CLOUD_ID_PATTERN.test(value.trim());
}

export function invalidCloudIdMessage(value: string): string {
  const shown = value.trim().length > 40 ? `${value.trim().slice(0, 40)}…` : value.trim();
  return (
    `Cloud ID "${shown}" is not a valid Atlassian Cloud ID. It is a UUID such as ` +
    "1324a887-45db-1bf4-1e99-ef0ff456d421; open https://<your-site>.atlassian.net/_edge/tenant_info to find it. " +
    "Leave Cloud ID empty unless you use a scoped API token."
  );
}
