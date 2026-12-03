// ADR-0082

export interface ForegroundTabPresence {
  url: string;
  title: string;
  host: string;
  tab_id: number | null;
  recorded_at: number;
  received_at: number;
}

export const FOREGROUND_PRESENCE_TTL_MS = 5 * 60_000;

let current: ForegroundTabPresence | null = null;

export function setForegroundTabPresence(input: Omit<ForegroundTabPresence, "received_at">): ForegroundTabPresence {
  current = { ...input, received_at: Date.now() };
  return current;
}

export function getForegroundTabPresence(now: number = Date.now()): ForegroundTabPresence | null {
  if (!current) return null;
  if (now - current.received_at > FOREGROUND_PRESENCE_TTL_MS) return null;
  return current;
}

export function clearForegroundTabPresence(): void {
  current = null;
}
