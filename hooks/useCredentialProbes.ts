"use client";
import { useEffect, useState } from "react";
import { api } from "@/api/client";
import type { Credential } from "@/api/types";

// Probe outcomes live in a module-level cache so re-mounts don't re-hit upstream APIs;
// `jarela:credentials-changed` invalidates it.
export type CredentialProbeState = "idle" | "running" | "ok" | "error" | "unsupported";

export interface CredentialProbeResult {
  state: CredentialProbeState;
  message?: string;
  testedAt?: number;
}

const cache = new Map<string, CredentialProbeResult>();

function cacheKey(c: Pick<Credential, "provider" | "id">): string {
  return `${c.provider}::${c.id}`;
}

if (typeof window !== "undefined") {
  window.addEventListener("jarela:credentials-changed", () => {
    cache.clear();
  });
}

async function runProbe(c: Credential): Promise<CredentialProbeResult> {
  try {
    const res = await api.integrations.test(c.provider, c.id);
    return res.ok
      ? { state: "ok", testedAt: Date.now() }
      : { state: "error", message: res.error ?? "Probe failed", testedAt: Date.now() };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    // 404 = no probe registered for this provider ("no opinion"); anything else is red.
    if (/^404\b/.test(msg)) return { state: "unsupported", testedAt: Date.now() };
    return { state: "error", message: msg, testedAt: Date.now() };
  }
}

// Probes every shown credential in parallel; re-runs only when the set of ids changes.
export function useCredentialProbes(credentials: Credential[]): Map<string, CredentialProbeResult> {
  const [results, setResults] = useState(() => new Map<string, CredentialProbeResult>(
    credentials.map((c) => [c.id, cache.get(cacheKey(c)) ?? { state: "idle" }]),
  ));

  const idsKey = credentials.map((c) => c.id).sort().join("|");

  useEffect(() => {
    let cancelled = false;

    // Seed running state for any credential without a cached result.
    setResults((prev) => {
      const next = new Map(prev);
      for (const c of credentials) {
        const cached = cache.get(cacheKey(c));
        if (cached) next.set(c.id, cached);
        else if ((next.get(c.id) ?? { state: "idle" }).state === "idle") {
          next.set(c.id, { state: "running" });
        }
      }
      return next;
    });

    const pending = credentials.filter((c) => !cache.has(cacheKey(c)));
    if (pending.length === 0) return;

    void Promise.all(
      pending.map(async (c) => {
        const r = await runProbe(c);
        cache.set(cacheKey(c), r);
        if (!cancelled) setResults((prev) => new Map(prev).set(c.id, r));
      }),
    );

    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [idsKey]);

  return results;
}
