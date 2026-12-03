import { NextRequest, NextResponse } from "next/server";
import { buildAuthorizeUrl, createFlow } from "@/lib/integrations/microsoft-oauth";
import { isMaskedSecret } from "@/lib/utils/secret-mask";
import { errorResponse } from "@/lib/api/responses";
import { MASKED_CLIENT_SECRET_ERROR, resolveOAuthStartClient } from "@/app/api/v1/integrations/oauth-callback";

// Microsoft requires the redirect URI to be pre-registered on the Azure app.
export async function POST(req: NextRequest) {
  const client = await resolveOAuthStartClient(req, "outlook");
  if (client instanceof NextResponse) return client;
  const { clientId, clientSecret, redirectUri, credentialId } = client;

  if (!clientId || !clientSecret) {
    return errorResponse("client_id and client_secret are required (save them first or include in this request)", 400);
  }
  if (isMaskedSecret(clientSecret)) return errorResponse(MASKED_CLIENT_SECRET_ERROR, 400);

  const { state } = createFlow({ clientId, clientSecret, redirectUri, credentialId });
  const authorizeUrl = buildAuthorizeUrl({ clientId, redirectUri, state });
  return NextResponse.json({ authorize_url: authorizeUrl, state, redirect_uri: redirectUri });
}
