// Shared pre-flight check for calendar write tools. Runs before any provider
// call so an inverted or zero-length window never creates an event or sends
// invites. Unparseable values are left to the schema/provider to report.
export function eventWindowError(startIso: string | undefined, endIso: string | undefined): string | null {
  if (startIso === undefined || endIso === undefined) return null;
  const start = Date.parse(startIso);
  const end = Date.parse(endIso);
  if (Number.isNaN(start) || Number.isNaN(end)) return null;
  return end > start ? null : `end_iso must be after start_iso (got ${startIso} → ${endIso})`;
}

/** Default listing window: now → +7 days. Keeps "what's on my schedule" cheap. */
export function defaultEventWindow(timeMin: string | undefined, timeMax: string | undefined): { start: string; end: string } {
  const now = new Date();
  const inAWeek = new Date(now.getTime() + 7 * 24 * 60 * 60 * 1000);
  return { start: timeMin ?? now.toISOString(), end: timeMax ?? inAWeek.toISOString() };
}

/** Provider responses carry `error` on failure; otherwise return the slimmed event. */
export function slimmedOrError<T extends { error?: string }>(data: T, slim: (event: T) => Record<string, unknown>): string {
  return data.error ? JSON.stringify({ error: data.error }) : JSON.stringify(slim(data));
}
