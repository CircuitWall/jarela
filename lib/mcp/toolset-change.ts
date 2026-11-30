import type { ToolsetChangeNotice } from "@/lib/lifecycle/system-signals";

/**
 * Compare each server's freshly loaded tool names with the baseline from its
 * last successful load. A server with no baseline has not "changed" — its
 * first load only seeds the baseline. Servers whose name set is identical are
 * omitted, so the result is empty when nothing changed.
 */
export function detectToolsetChanges(
  previous: ReadonlyMap<string, ReadonlySet<string>>,
  loaded: ReadonlyMap<string, ReadonlySet<string>>,
): ToolsetChangeNotice[] {
  const changes: ToolsetChangeNotice[] = [];
  for (const [server, after] of loaded) {
    const before = previous.get(server);
    if (!before) continue;
    const added = [...after].filter((name) => !before.has(name));
    const removed = [...before].filter((name) => !after.has(name));
    if (added.length === 0 && removed.length === 0) continue;
    changes.push({ server, added, removed, before, after });
  }
  return changes;
}
