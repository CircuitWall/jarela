import { NextRequest, NextResponse } from "next/server";
import { buildAuthorizeUrl, createFlow, generatePkce, getDefaultGoogleClient } from "@/lib/integrations/gmail-oauth";
import { isMaskedSecret } from "@/lib/utils/secret-mask";
import { errorResponse } from "@/lib/api/responses";
import { MASKED_CLIENT_SECRET_ERROR, resolveOAuthStartClient } from "@/app/api/v1/integrations/oauth-callback";

// Falls back to the bundled Desktop client (id only): Desktop+PKCE needs no client_secret.
export async function POST(req: NextRequest) {
  const client = await resolveOAuthStartClient(req, "gmail", () => getDefaultGoogleClient().client_id);
  if (client instanceof NextResponse) return client;
  const { clientId, clientSecret, redirectUri, credentialId } = client;

  if (!clientId) return errorResponse("client_id is required (or set JARELA_GMAIL_CLIENT_ID in the server env)", 400);
  // A secret corrupted by an earlier save-without-retype must not reach Google.
  if (clientSecret && isMaskedSecret(clientSecret)) return errorResponse(MASKED_CLIENT_SECRET_ERROR, 400);

  const pkce = generatePkce();
  const { state } = createFlow({
    clientId,
    clientSecret: clientSecret ?? "",
    redirectUri,
    codeVerifier: pkce.verifier,
    credentialId,
  });
  const authorizeUrl = buildAuthorizeUrl({ clientId, redirectUri, state, codeChallenge: pkce.challenge });
  return NextResponse.json({ authorize_url: authorizeUrl, state, redirect_uri: redirectUri });
}
