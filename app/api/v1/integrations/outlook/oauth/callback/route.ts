import { NextRequest } from "next/server";
import { exchangeCode, getFlow, updateFlow } from "@/lib/integrations/microsoft-oauth";
import { saveIntegration } from "@/lib/stores/integrations";
import { getCredential, getCredentialParams, updateCredential } from "@/lib/stores/credentials";
import { assertPersisted, handleOAuthCallback, OAuthCallbackError, type PersistResult } from "@/app/api/v1/integrations/oauth-callback";
import { NOT_FOUND_ERRORS } from "@/lib/api/errors";

export function GET(req: NextRequest) {
  return handleOAuthCallback(req, {
    vendor: "Microsoft",
    getFlow: (state) => getFlow(state),
    updateFlow: (state, patch) => updateFlow(state, patch),
    describeError: (error, url) => {
      const description = url.searchParams.get("error_description");
      return description ? `${error}: ${description}` : error;
    },
    async complete(flow, code) {
      const tok = await exchangeCode({
        code,
        clientId: flow.clientId,
        clientSecret: flow.clientSecret,
        redirectUri: flow.redirectUri,
      });
      if (!tok.refresh_token) {
        throw new OAuthCallbackError(
          "Microsoft did not return a refresh_token. Make sure your Azure app " +
          "registration includes the offline_access scope and that the consent " +
          "screen approves it.",
        );
      }
      assertPersisted(persistRefreshToken({
        credentialId: flow.credentialId,
        clientId: flow.clientId,
        clientSecret: flow.clientSecret,
        refreshToken: tok.refresh_token,
      }));
      return "Outlook connected. You can close this tab and return to Jarela.";
    },
  });
}

function persistRefreshToken(input: {
  credentialId?: string;
  clientId: string;
  clientSecret: string;
  refreshToken: string;
}): PersistResult {
  const params = { client_id: input.clientId, client_secret: input.clientSecret, refresh_token: input.refreshToken };
  if (input.credentialId) {
    const cred = getCredential(input.credentialId);
    if (!cred || cred.provider !== "outlook") return { error: NOT_FOUND_ERRORS.CREDENTIAL };
    updateCredential(input.credentialId, { auth_method: "oauth", params: { ...getCredentialParams(cred), ...params } });
    return { ok: true };
  }
  const saved = saveIntegration("outlook", params);
  return "error" in saved ? saved : { ok: true };
}
