import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import type { OAuthFlow } from "@/lib/utils/oauth-flow-store";
import { getIntegrationRaw } from "@/lib/stores/integrations";
import { getCredential, getCredentialParams } from "@/lib/stores/credentials";
import { isMaskedSecret } from "@/lib/utils/secret-mask";
import { sanitizeOAuthInput } from "@/lib/utils/oauth-input";
import { errorMessage } from "@/lib/utils/error";
import { errorResponse } from "@/lib/api/responses";
import { NOT_FOUND_ERRORS } from "@/lib/api/errors";

export function oauthHtmlResponse(message: string, isError: boolean): NextResponse {
  const color = isError ? "#fca5a5" : "#86efac";
  const title = isError ? "Authorization failed" : "Authorization complete";
  const body = `<!doctype html>
<html><head><meta charset="utf-8"><title>${title}</title>
<style>
  body { font-family: ui-sans-serif, system-ui, sans-serif; background: #0a0a0a; color: #e5e5e5;
         display: flex; align-items: center; justify-content: center; min-height: 100vh; margin: 0; }
  .card { max-width: 32rem; padding: 2rem; border: 1px solid #27272a; border-radius: 0.5rem;
          background: #18181b; }
  h1 { font-size: 1.1rem; margin: 0 0 0.75rem; color: ${color}; }
  p  { margin: 0; line-height: 1.5; font-size: 0.9rem; color: #d4d4d8; }
</style></head>
<body><div class="card"><h1>${title}</h1><p>${escapeHtml(message)}</p></div>
<script>setTimeout(()=>{try{window.close()}catch(_){}}, 2000);</script>
</body></html>`;
  return new NextResponse(body, { status: 200, headers: { "Content-Type": "text/html; charset=utf-8" } });
}

export function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]!));
}

type OAuthProvider = "atlassian" | "gmail" | "outlook";

// GET /oauth/status?state=… → { status: "pending"|"done"|"error"|"unknown", error? }
export function oauthStatusResponse(req: NextRequest, getFlow: (state: string) => OAuthFlow | undefined): NextResponse {
  const state = req.nextUrl.searchParams.get("state") ?? "";
  if (!state) return NextResponse.json({ status: "unknown" }, { status: 400 });
  const flow = getFlow(state);
  if (!flow) return NextResponse.json({ status: "unknown" });
  return NextResponse.json({ status: flow.status, error: flow.error });
}

// Strip all whitespace (incl. zero-width chars from password managers) so the
// provider doesn't reject a pasted secret as `invalid_client`.
const sanitizedField = z.string().optional().transform((v) => sanitizeOAuthInput(v));

const OAuthStartBody = z.object({
  client_id: sanitizedField,
  client_secret: sanitizedField,
  credential_id: z.string().trim().min(1).optional(),
});

export const MASKED_CLIENT_SECRET_ERROR =
  "Saved client_secret looks like a placeholder. Re-enter the real OAuth client secret on this credential and click Save, then Connect again.";

export interface OAuthStartClient {
  clientId?: string;
  clientSecret?: string;
  credentialId?: string;
  redirectUri: string;
}

// Client values resolve: unmasked body → targeted credential → default integration → bundled id.
export async function resolveOAuthStartClient(
  req: NextRequest,
  provider: OAuthProvider,
  defaultClientId?: () => string | undefined,
): Promise<OAuthStartClient | NextResponse> {
  const parsed = OAuthStartBody.safeParse(await req.json().catch(() => ({})));
  if (!parsed.success) return errorResponse(parsed.error.issues[0]?.message ?? "invalid body", 400);
  const { client_id, client_secret, credential_id } = parsed.data;
  const targeted = credential_id ? getCredential(credential_id) : null;
  if (credential_id && (!targeted || targeted.provider !== provider)) {
    return errorResponse(NOT_FOUND_ERRORS.CREDENTIAL, 404);
  }
  const targetedParams = targeted ? getCredentialParams(targeted) : {};
  const existing = getIntegrationRaw(provider) ?? {};
  const unmasked = (value: string | undefined) => (value && !isMaskedSecret(value) ? value : undefined);
  return {
    clientId: unmasked(client_id)
      ?? (targetedParams.client_id as string | undefined) ?? existing.client_id ?? defaultClientId?.(),
    clientSecret: unmasked(client_secret) ?? (targetedParams.client_secret as string | undefined) ?? existing.client_secret,
    credentialId: targeted?.id,
    redirectUri: `${req.nextUrl.origin}/api/v1/integrations/${provider}/oauth/callback`,
  };
}

export class OAuthCallbackError extends Error {
  constructor(message: string, readonly page: string = message) {
    super(message);
  }
}

export type PersistResult = { error: string } | { ok: true };

export function assertPersisted(saved: PersistResult): void {
  if ("error" in saved) throw new OAuthCallbackError(saved.error, `Failed to save: ${saved.error}`);
}

interface OAuthCallbackSpec {
  vendor: string;
  getFlow(state: string): OAuthFlow | undefined;
  updateFlow(state: string, patch: Partial<OAuthFlow>): void;
  describeError?(error: string, url: URL): string;
  // Exchanges the code and persists the integration; returns the success page text.
  complete(flow: OAuthFlow, code: string): Promise<string>;
}

// GET /oauth/callback?code=…&state=… after consent; the panel polls /oauth/status.
export async function handleOAuthCallback(req: NextRequest, spec: OAuthCallbackSpec): Promise<NextResponse> {
  const url = req.nextUrl;
  const state = url.searchParams.get("state") ?? "";
  const code = url.searchParams.get("code") ?? "";
  const errParam = url.searchParams.get("error");

  const flow = state ? spec.getFlow(state) : undefined;
  if (!flow) return oauthHtmlResponse("Authorization session not found or expired. Please retry from Jarela.", true);
  const fail = (error: string, page: string) => {
    spec.updateFlow(state, { status: "error", error });
    return oauthHtmlResponse(page, true);
  };

  if (errParam) {
    const msg = spec.describeError?.(errParam, url) ?? errParam;
    return fail(msg, `${spec.vendor} reported an error: ${msg}. You can close this tab.`);
  }
  if (!code) return fail("no code returned", `${spec.vendor} did not return an authorization code.`);

  try {
    const message = await spec.complete(flow, code);
    spec.updateFlow(state, { status: "done" });
    return oauthHtmlResponse(message, false);
  } catch (e) {
    if (e instanceof OAuthCallbackError) return fail(e.message, e.page);
    const msg = errorMessage(e);
    return fail(msg, `Token exchange failed: ${msg}`);
  }
}
