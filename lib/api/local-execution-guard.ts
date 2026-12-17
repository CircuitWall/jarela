import { isLoopbackRequest } from "@/lib/auth/access";
import { isMasterKeyLocked } from "@/lib/crypto/master-key";
import { isScreenLocked } from "@/lib/security/screen-lock";
import { errorResponse } from "./responses";

/**
 * The one definition of "this request came from the machine itself". A Host header is client-controlled,
 * so a request that carries a Tailscale identity came through the proxy even when its Host says localhost,
 * and is refused. Returns the 403 to send, or null to continue. Lock state is the caller's concern.
 */
export function loopbackOnly(req: Request) {
  if (!isLoopbackRequest(req) || req.headers.get("tailscale-user-login")) return errorResponse("loopback-only", 403);
  return null;
}

/** Loopback-only, and refused with 423 while the master key or the idle screen is locked. */
export function localExecutionGuard(req: Request) {
  const refused = loopbackOnly(req);
  if (refused) return refused;
  if (isMasterKeyLocked() || isScreenLocked()) return errorResponse("locked", 423);
  return null;
}
