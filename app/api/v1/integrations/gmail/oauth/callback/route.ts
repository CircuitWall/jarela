import { NextRequest } from "next/server";
import { exchangeCode, getFlow, isDefaultGoogleClient, updateFlow } from "@/lib/integrations/gmail-oauth";
import { saveIntegration } from "@/lib/stores/integrations";
import { getCredential, getCredentialParams, updateCredential } from "@/lib/stores/credentials";
import { assertPersisted, handleOAuthCallback, OAuthCallbackError, type PersistResult } from "@/app/api/v1/integrations/oauth-callback";
import { NOT_FOUND_ERRORS } from "@/lib/api/errors";

export function GET(req: NextRequest) {
  return handleOAuthCallback(req, {
    vendor: "Google",
    getFlow: (state) => getFlow(state),
    updateFlow: (state, patch) => updateFlow(state, patch),
    async complete(flow, code) {
      if (!flow.codeVerifier) {
        // A flow row from a downgraded process; restart with a PKCE-aware /oauth/start.
        throw new OAuthCallbackError("OAuth session is stale (missing PKCE verifier). Click Connect again.");
      }
      const tok = await exchangeCode({
        code,
        clientId: flow.clientId,
        clientSecret: flow.clientSecret || undefined,
        redirectUri: flow.redirectUri,
        codeVerifier: flow.codeVerifier,
      });
      if (!tok.refresh_token) {
        throw new OAuthCallbackError(
          "Google did not return a refresh_token. This usually means you have previously " +
          "authorized this client. Revoke it at https://myaccount.google.com/permissions and retry.",
        );
      }
      assertPersisted(persistRefreshToken({
        credentialId: flow.credentialId,
        clientId: flow.clientId,
        clientSecret: flow.clientSecret || undefined,
        refreshToken: tok.refresh_token,
      }));
      return "Gmail connected. You can close this tab and return to Jarela.";
    },
  });
}

// The bundled Desktop client persists only the refresh token (its id is re-derived; PKCE has no secret).
function persistRefreshToken(input: {
  credentialId?: string;
  clientId: string;
  clientSecret?: string;
  refreshToken: string;
}): PersistResult {
  const isBundled = isDefaultGoogleClient(input.clientId) && !input.clientSecret;
  if (input.credentialId) {
    const cred = getCredential(input.credentialId);
    if (!cred || cred.provider !== "gmail") return { error: NOT_FOUND_ERRORS.CREDENTIAL };
    const merged: Record<string, unknown> = { ...getCredentialParams(cred), refresh_token: input.refreshToken };
    if (isBundled) {
      // Drop BYO leftovers so the resolver falls through to the bundle.
      delete merged.client_id;
      delete merged.client_secret;
    } else {
      merged.client_id = input.clientId;
      if (input.clientSecret) merged.client_secret = input.clientSecret;
      else delete merged.client_secret;
    }
    updateCredential(input.credentialId, { auth_method: "oauth", params: merged });
    return { ok: true };
  }
  const incoming: Record<string, string> = { refresh_token: input.refreshToken };
  if (!isBundled) {
    incoming.client_id = input.clientId;
    if (input.clientSecret) incoming.client_secret = input.clientSecret;
  }
  const saved = saveIntegration("gmail", incoming);
  return "error" in saved ? saved : { ok: true };
}
