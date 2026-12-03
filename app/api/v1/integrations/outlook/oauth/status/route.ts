import { NextRequest } from "next/server";
import { getFlow } from "@/lib/integrations/microsoft-oauth";
import { oauthStatusResponse } from "@/app/api/v1/integrations/oauth-callback";

export function GET(req: NextRequest) {
  return oauthStatusResponse(req, (state) => getFlow(state));
}
