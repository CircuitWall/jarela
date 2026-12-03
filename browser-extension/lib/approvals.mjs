// Per-host approval gate for agent-driven browser control. Persisted as a
// flat `{ [hostname]: "always" | "denied" }` map (scheme/port ignored); no
// entry means "ask". The prompt is reserved for tabs the user cannot see —
// on the focused tab the overlay narrates every step and Stop is one click
// away (ADR-0083). Deliberately NOT reconciled with the server's allowed-sites
// list, which governs the much stronger cookie-passthrough grant.

export const STORAGE_KEY = "jarelaBrowserApprovals";

function isValidState(s) { return s === "always" || s === "denied"; }

export function normalizeHost(host) {
  if (typeof host !== "string") return null;
  const h = host.trim().toLowerCase();
  if (!h) return null;
  // Strip any accidental scheme/path/port.
  try {
    if (h.includes("://")) return new URL(h).hostname.toLowerCase();
  } catch {
    // Fall through: treat as a bare hostname.
  }
  return h.split("/")[0].split(":")[0];
}

export async function getAllApprovals(storage) {
  const raw = await storage.get(STORAGE_KEY);
  const map = raw?.[STORAGE_KEY];
  if (!map || typeof map !== "object") return {};
  const out = {};
  for (const [k, v] of Object.entries(map)) {
    const host = normalizeHost(k);
    if (host && isValidState(v)) out[host] = v;
  }
  return out;
}

export async function getApproval(storage, host) {
  const h = normalizeHost(host);
  return h ? (await getAllApprovals(storage))[h] : undefined;
}

export async function setApproval(storage, host, state) {
  const h = normalizeHost(host);
  if (!h) throw new Error("approvals: invalid host");
  if (!isValidState(state)) throw new Error("approvals: invalid state");
  const all = await getAllApprovals(storage);
  all[h] = state;
  await storage.set({ [STORAGE_KEY]: all });
}

export async function clearApproval(storage, host) {
  const h = normalizeHost(host);
  if (!h) return;
  const all = await getAllApprovals(storage);
  if (!(h in all)) return;
  delete all[h];
  await storage.set({ [STORAGE_KEY]: all });
}

// The whole policy: denied → deny; focused target or "always" → allow; else prompt.
export function decideGate({ approval, targetFocused }) {
  if (approval === "denied") return "deny";
  return targetFocused || approval === "always" ? "allow" : "prompt";
}

// `prompt` resolves to "once" | "always" | "deny"; anything else is a soft
// dismiss (rejected, nothing persisted). Returns `{ allow, reason?, persisted? }`.
export async function gateCommand({ storage, host, action, prompt, targetFocused = false, promptDetails = null }) {
  const h = normalizeHost(host);
  if (!h) return { allow: false, reason: "no active tab origin" };
  const current = await getApproval(storage, h);
  const decision = decideGate({ approval: current, targetFocused });
  if (decision === "deny") {
    return { allow: false, reason: `agent control denied for ${h}` };
  }
  if (decision === "allow") return { allow: true };
  let choice;
  try {
    choice = await prompt({ host: h, action, details: promptDetails, targetFocused });
  } catch (err) {
    return { allow: false, reason: err instanceof Error ? err.message : String(err) };
  }
  if (choice === "always") {
    await setApproval(storage, h, "always");
    return { allow: true, persisted: "always" };
  }
  if (choice === "deny") {
    await setApproval(storage, h, "denied");
    return { allow: false, reason: `user denied agent control for ${h}`, persisted: "denied" };
  }
  if (choice === "once") return { allow: true };
  return { allow: false, reason: "user dismissed approval prompt" };
}
