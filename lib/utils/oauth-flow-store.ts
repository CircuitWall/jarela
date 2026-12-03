// Ephemeral store for in-app OAuth flows: /oauth/start stashes the client
// credentials under a random `state`, /oauth/callback exchanges the code,
// and the panel polls /oauth/status. Pinned to globalThis so dev HMR keeps
// pending flows; each provider passes its own `globalKey`.

import { randomBytes } from "node:crypto";
import { getOrCreateGlobal } from "@/lib/utils/global-state";

export interface OAuthFlow {
  createdAt: number;
  clientId: string;
  clientSecret: string;
  redirectUri: string;
  // Per-flow PKCE verifier (RFC 7636); required by Google Desktop clients.
  codeVerifier?: string;
  scopes?: string[];
  // Re-authorization target: write the refresh token onto this credential row.
  credentialId?: string;
  status: "pending" | "done" | "error";
  error?: string;
}

export interface OAuthFlowStore {
  create(
    input: Pick<OAuthFlow, "clientId" | "clientSecret" | "redirectUri" | "codeVerifier" | "scopes" | "credentialId">,
  ): { state: string; flow: OAuthFlow };
  get(state: string): OAuthFlow | undefined;
  update(state: string, patch: Partial<OAuthFlow>): void;
  delete(state: string): void;
}

const DEFAULT_TTL_MS = 10 * 60 * 1000;
const DEFAULT_MAX_FLOWS = 32;

export function createOAuthFlowStore(opts: {
  globalKey: string;
  ttlMs?: number;
  maxFlows?: number;
}): OAuthFlowStore {
  const ttlMs = opts.ttlMs ?? DEFAULT_TTL_MS;
  const maxFlows = opts.maxFlows ?? DEFAULT_MAX_FLOWS;
  const flows = getOrCreateGlobal<Map<string, OAuthFlow>>(opts.globalKey, () => new Map());

  function gc(): void {
    const now = Date.now();
    for (const [k, v] of flows) {
      if (now - v.createdAt > ttlMs) flows.delete(k);
    }
    // Hard cap so a stuck UI can't grow this unbounded.
    if (flows.size > maxFlows) {
      const oldest = [...flows.entries()].sort((a, b) => a[1].createdAt - b[1].createdAt);
      for (let i = 0; i < oldest.length - maxFlows; i++) flows.delete(oldest[i][0]);
    }
  }

  return {
    create(input) {
      gc();
      const state = randomBytes(16).toString("hex");
      const flow: OAuthFlow = { createdAt: Date.now(), status: "pending", ...input };
      flows.set(state, flow);
      return { state, flow };
    },
    get(state) {
      gc();
      return flows.get(state);
    },
    update(state, patch) {
      const f = flows.get(state);
      if (f) Object.assign(f, patch);
    },
    delete(state) {
      flows.delete(state);
    },
  };
}
