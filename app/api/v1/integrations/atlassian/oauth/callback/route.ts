import { NextRequest } from "next/server";
import { exchangeCode, getAccessibleResources, getFlow, getUserInfo, updateFlow } from "@/lib/integrations/atlassian-oauth";
import { createCredential, getCredential, getCredentialParams, getDefaultCredential, updateCredential } from "@/lib/stores/credentials";
import { assertPersisted, handleOAuthCallback, OAuthCallbackError, type PersistResult } from "@/app/api/v1/integrations/oauth-callback";
import { NOT_FOUND_ERRORS } from "@/lib/api/errors";

export function GET(req: NextRequest) {
  return handleOAuthCallback(req, {
    vendor: "Atlassian",
    getFlow: (state) => getFlow(state),
    updateFlow: (state, patch) => updateFlow(state, patch),
    async complete(flow, code) {
      const tok = await exchangeCode({
        code,
        clientId: flow.clientId,
        clientSecret: flow.clientSecret,
        redirectUri: flow.redirectUri,
      });
      if (!tok.refresh_token) {
        throw new OAuthCallbackError(
          "Atlassian did not return a refresh_token. Make sure your OAuth app includes the " +
          "'offline_access' scope and that you grant consent when prompted.",
        );
      }

      // Non-fatal lookups: the token is saved regardless; site and user are informational.
      const site = await getAccessibleResources(tok.access_token).then((resources) => resources[0], () => undefined);
      const user = await getUserInfo(tok.access_token).catch(() => undefined);
      const userDisplay = user?.name || user?.email ? ` as ${user.name || user.email}` : "";

      assertPersisted(persistTokens({
        credentialId: flow.credentialId,
        clientId: flow.clientId,
        clientSecret: flow.clientSecret,
        refreshToken: tok.refresh_token,
        cloudId: site?.id,
        siteUrl: site?.url,
      }));
      return `Atlassian connected${userDisplay}.${site?.name ? ` Default site: ${site.name}.` : ""} ` +
        "You can close this tab and return to Jarela.";
    },
  });
}

// Bypasses saveIntegration(), which keeps only the API-token fields.
function persistTokens(input: {
  credentialId?: string;
  clientId: string;
  clientSecret: string;
  refreshToken: string;
  cloudId?: string;
  siteUrl?: string;
}): PersistResult {
  const target = input.credentialId
    ? getCredential(input.credentialId)
    : getDefaultCredential("integration", "atlassian");
  if (input.credentialId && (!target || target.provider !== "atlassian")) return { error: NOT_FOUND_ERRORS.CREDENTIAL };
  const params: Record<string, unknown> = {
    ...(target ? getCredentialParams(target) : {}),
    client_id: input.clientId,
    client_secret: input.clientSecret,
    refresh_token: input.refreshToken,
  };
  if (input.cloudId) params.cloud_id = input.cloudId;
  if (input.siteUrl) params.url = input.siteUrl;
  if (target) {
    updateCredential(target.id, { auth_method: "oauth", params });
  } else {
    createCredential({ id: "integration-atlassian", type: "integration", provider: "atlassian", auth_method: "oauth", params });
  }
  return { ok: true };
}
