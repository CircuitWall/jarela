"use client";
import { useCallback, useEffect, useRef, useState } from "react";
import { unified } from "@/hooks/hookUtils";
import { readBrowserValue, removeBrowserValue, writeBrowserValue } from "@/lib/ui/browser-store";

// ADR-0022: per-agent message-channel display filters. Mirrors `DISPLAY_FILTER_KEYS` in
// `lib/stores/agent-configs.ts` — keep both lists in sync. `tool_use` and `thinking` are UI-only.
export const MESSAGE_FILTER_KEYS = [
  "scheduled_task",
  "watcher",
  "bridge",
  "extension",
  "page_capture",
  "synthetic",
  "tool_use",
  "thinking",
] as const;
export type MessageFilterKey = (typeof MESSAGE_FILTER_KEYS)[number];

export type MessageFilters = Record<MessageFilterKey, boolean>;

const LEGACY_GLOBAL_KEY = "jarela:msg-category-filters";
const CACHE_KEY_PREFIX = "jarela:msg-filters:"; // + agentId
const MIGRATION_FLAG_KEY = "jarela:msg-filters:legacy-migrated";

const DEFAULTS = Object.fromEntries(MESSAGE_FILTER_KEYS.map((key) => [key, true])) as MessageFilters;

function readJson<T>(key: string): T | null {
  const raw = readBrowserValue(key);
  if (!raw) return null;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

function readCache(agentId: string): MessageFilters | null {
  const parsed = readJson<Partial<MessageFilters>>(CACHE_KEY_PREFIX + agentId);
  return parsed ? { ...DEFAULTS, ...parsed } : null;
}

function writeCache(agentId: string, filters: MessageFilters): void {
  writeBrowserValue(CACHE_KEY_PREFIX + agentId, JSON.stringify(filters));
}

function filtersUrl(agentId: string): string {
  return `/api/v1/agents/${encodeURIComponent(agentId)}/display-filters`;
}

// Server merges partial PUTs so multi-tab toggles don't clobber; failures keep the optimistic state.
function putFilters(agentId: string, filters: Partial<MessageFilters> | null): Promise<unknown> {
  return fetch(filtersUrl(agentId), {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ filters }),
  }).catch(() => {});
}

// One-shot: move the legacy global localStorage filters onto the agent being viewed.
async function migrateLegacyFilters(agentId: string): Promise<void> {
  const legacy = readBrowserValue(MIGRATION_FLAG_KEY) ? null : readJson<Partial<MessageFilters>>(LEGACY_GLOBAL_KEY);
  if (!legacy) return;
  await putFilters(agentId, legacy);
  writeBrowserValue(MIGRATION_FLAG_KEY, "1");
  removeBrowserValue(LEGACY_GLOBAL_KEY);
}

/**
 * Per-agent message-channel display filters. `agent_configs.display_filters` is canonical;
 * localStorage caches per agent to avoid toolbar flicker. Without an agent id the hook
 * shows defaults and toggles are local only.
 */
export function useMessageFilters(agentId?: string | null) {
  const [filters, setFilters] = useState<MessageFilters>(() =>
    agentId ? readCache(agentId) ?? DEFAULTS : DEFAULTS,
  );
  const filtersRef = useRef(filters);
  // Bumped on every agent change and toggle so late GET responses are dropped.
  const seqRef = useRef(0);

  const apply = useCallback((next: MessageFilters) => {
    filtersRef.current = next;
    setFilters(next);
  }, []);

  useEffect(() => {
    const mySeq = ++seqRef.current;
    if (!agentId) {
      apply(DEFAULTS);
      return;
    }
    apply(readCache(agentId) ?? DEFAULTS);
    let cancelled = false;

    (async () => {
      try {
        await migrateLegacyFilters(agentId);
        const res = await fetch(filtersUrl(agentId), { method: "GET" });
        if (!res.ok) return;
        const body = (await res.json()) as { filters: Partial<MessageFilters> };
        if (cancelled || mySeq !== seqRef.current) return;
        const merged = { ...DEFAULTS, ...body.filters };
        apply(merged);
        writeCache(agentId, merged);
      } catch {
        /* offline / first-launch race — defaults are fine */
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [agentId, apply]);

  const toggle = useCallback((key: MessageFilterKey) => {
    const next = { ...filtersRef.current, [key]: !filtersRef.current[key] };
    apply(next);
    if (!agentId) return;
    writeCache(agentId, next);
    seqRef.current++;
    void putFilters(agentId, { [key]: next[key] });
  }, [agentId, apply]);

  const reset = useCallback(() => {
    apply(DEFAULTS);
    if (!agentId) return;
    writeCache(agentId, DEFAULTS);
    seqRef.current++;
    void putFilters(agentId, null);
  }, [agentId, apply]);

  return unified({ filters }, { toggle, reset });
}
