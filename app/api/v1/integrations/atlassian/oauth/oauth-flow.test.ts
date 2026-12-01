import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { POST as start } from "./start/route";
import { GET as callback } from "./callback/route";
import { GET as status } from "./status/route";
import { createCredential, getCredential, getCredentialParams, getDefaultCredential, updateCredential } from "@/lib/stores/credentials";
import { getIntegrationRaw } from "@/lib/stores/integrations";
import { resolveAtlassianOAuthStoreAuth } from "@/lib/tools/packages/default-packages/atlassian";

// Server half of the UI-led "Connect Atlassian" flow:
//   UI → POST /oauth/start → browser → Atlassian → GET /oauth/callback → UI polls /oauth/status
// Atlassian's endpoints are stubbed; everything else (flow store, encrypted
// credential store, token refresh bridge) is real.

const ORIGIN = "http://localhost:4312";
const REDIRECT = `${ORIGIN}/api/v1/integrations/atlassian/oauth/callback`;
const SITE = { id: "cloud-1", url: "https://acme.atlassian.net", name: "Acme", scopes: [], avatarUrl: "" };

let fetchMock: ReturnType<typeof vi.fn>;
let tokenBodies: Array<Record<string, unknown>>;

function stubAtlassian(opts: { refreshToken?: string | null; tokenStatus?: number } = {}) {
  tokenBodies = [];
  fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url === "https://auth.atlassian.com/oauth/token") {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      tokenBodies.push(body);
      if ((opts.tokenStatus ?? 200) !== 200) {
        return new Response(JSON.stringify({ error: "invalid_grant", error_description: "bad code" }), { status: opts.tokenStatus });
      }
      const refresh = opts.refreshToken === undefined ? "rt-1" : opts.refreshToken;
      return Response.json({
        access_token: body.grant_type === "refresh_token" ? "at-refreshed" : "at-1",
        ...(refresh ? { refresh_token: refresh } : {}),
        expires_in: 3600,
        scope: "offline_access",
      });
    }
    if (url === "https://api.atlassian.com/oauth/token/accessible-resources") return Response.json([SITE]);
    if (url === "https://api.atlassian.com/me") return Response.json({ name: "Ada", email: "ada@acme.test", account_id: "a1" });
    throw new Error(`unexpected fetch ${url}`);
  });
  vi.stubGlobal("fetch", fetchMock);
}

async function startFlow(body: Record<string, unknown>) {
  const res = await start(new NextRequest(`${ORIGIN}/api/v1/integrations/atlassian/oauth/start`, {
    method: "POST",
    body: JSON.stringify(body),
  }));
  return { res, json: (await res.json()) as { authorize_url: string; state: string; redirect_uri: string; error?: string } };
}

async function runCallback(query: string) {
  const res = await callback(new NextRequest(`${REDIRECT}?${query}`));
  return { res, html: await res.text() };
}

async function pollStatus(state: string) {
  const res = await status(new NextRequest(`${ORIGIN}/api/v1/integrations/atlassian/oauth/status?state=${state}`));
  return (await res.json()) as { status: string; error?: string };
}

describe("atlassian UI-led OAuth flow (server side)", () => {
  beforeEach(() => stubAtlassian());
  afterEach(() => vi.unstubAllGlobals());

  it("start returns a consent URL bound to the redirect URI, with offline_access, and a pending state", async () => {
    const { res, json } = await startFlow({ client_id: "cid", client_secret: "sec" });
    expect(res.status).toBe(200);
    expect(json.redirect_uri).toBe(REDIRECT);
    const url = new URL(json.authorize_url);
    expect(url.origin + url.pathname).toBe("https://auth.atlassian.com/authorize");
    expect(url.searchParams.get("client_id")).toBe("cid");
    expect(url.searchParams.get("redirect_uri")).toBe(REDIRECT);
    expect(url.searchParams.get("state")).toBe(json.state);
    expect(url.searchParams.get("response_type")).toBe("code");
    expect(url.searchParams.get("scope")?.split(" ")).toEqual(expect.arrayContaining(["offline_access", "read:jira-work", "write:jira-work"]));
    expect(await pollStatus(json.state)).toEqual({ status: "pending" });
  });

  it("start rejects when no client id/secret is available anywhere", async () => {
    const { res, json } = await startFlow({});
    expect(res.status).toBe(400);
    expect(json.error).toMatch(/client_id and client_secret are required/);
  });

  it("start 404s for a credential that is not an atlassian credential", async () => {
    const { res } = await startFlow({ credential_id: "does-not-exist" });
    expect(res.status).toBe(404);
  });

  it("status reports unknown for a missing or unrecognised state", async () => {
    expect((await pollStatus("nope")).status).toBe("unknown");
    const res = await status(new NextRequest(`${ORIGIN}/api/v1/integrations/atlassian/oauth/status`));
    expect(res.status).toBe(400);
  });

  it("callback with an unknown state does not exchange anything", async () => {
    const { html } = await runCallback("code=abc&state=bogus");
    expect(html).toMatch(/not found or expired/);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("callback surfaces a provider error to the polling UI", async () => {
    const { json } = await startFlow({ client_id: "cid", client_secret: "sec" });
    const { html } = await runCallback(`error=access_denied&state=${json.state}`);
    expect(html).toMatch(/access_denied/);
    expect(await pollStatus(json.state)).toEqual({ status: "error", error: "access_denied" });
  });

  it("callback fails the flow when the token exchange is rejected", async () => {
    stubAtlassian({ tokenStatus: 400 });
    const { json } = await startFlow({ client_id: "cid", client_secret: "sec" });
    await runCallback(`code=abc&state=${json.state}`);
    expect(await pollStatus(json.state)).toEqual({ status: "error", error: "bad code" });
  });

  it("callback fails the flow when Atlassian returns no refresh_token", async () => {
    stubAtlassian({ refreshToken: null });
    const { json } = await startFlow({ client_id: "cid", client_secret: "sec" });
    await runCallback(`code=abc&state=${json.state}`);
    const s = await pollStatus(json.state);
    expect(s.status).toBe("error");
    expect(s.error).toMatch(/offline_access/);
  });

  it("HTML-escapes provider text exactly once", async () => {
    const { json } = await startFlow({ client_id: "cid", client_secret: "sec" });
    const { html } = await runCallback(`error=${encodeURIComponent('a"<b>')}&state=${json.state}`);
    expect(html).toContain("a&quot;&lt;b&gt;");
    expect(html).not.toContain("&amp;quot;");
  });

  // Order matters (shared DB): this creates the default `integration-atlassian`
  // row; the tests after it connect over that existing row.
  it("first-time connect with typed client credentials (no credential row) persists a usable connection", async () => {
    const { json } = await startFlow({ client_id: "typed-cid", client_secret: "typed-sec" });
    const { html } = await runCallback(`code=abc&state=${json.state}`);
    expect(html).not.toMatch(/Failed to save/);
    expect(await pollStatus(json.state)).toEqual({ status: "done" });

    const raw = getIntegrationRaw("atlassian");
    expect(raw).toMatchObject({
      client_id: "typed-cid", client_secret: "typed-sec", refresh_token: "rt-1", cloud_id: "cloud-1", url: SITE.url,
    });
    expect(await resolveAtlassianOAuthStoreAuth(raw!)).toEqual({
      url: SITE.url, accessToken: "at-refreshed", cloudId: "cloud-1",
    });
  });

  it("re-authorizes a saved credential row: tokens + site land on that row and the tool bridge can use them", async () => {
    createCredential({
      id: "integration-atlassian-work",
      type: "integration",
      provider: "atlassian",
      auth_method: "oauth",
      params: { client_id: "cid", client_secret: "sec" },
    });
    // No secrets in the body: start must resolve them from the saved row.
    const { json } = await startFlow({ credential_id: "integration-atlassian-work" });
    const { html } = await runCallback(`code=abc&state=${json.state}`);
    expect(html).toMatch(/Atlassian connected as Ada/);
    expect(await pollStatus(json.state)).toEqual({ status: "done" });

    expect(tokenBodies[0]).toMatchObject({
      grant_type: "authorization_code", code: "abc", client_id: "cid", client_secret: "sec", redirect_uri: REDIRECT,
    });
    const row = getCredential("integration-atlassian-work")!;
    expect(row.auth_method).toBe("oauth");
    expect(getCredentialParams(row)).toMatchObject({
      client_id: "cid", client_secret: "sec", refresh_token: "rt-1", cloud_id: "cloud-1", url: SITE.url,
    });

    const auth = await resolveAtlassianOAuthStoreAuth(
      getCredentialParams(row) as Record<string, string>,
    );
    expect(auth).toEqual({ url: SITE.url, accessToken: "at-refreshed", cloudId: "cloud-1" });
  });

  it("connecting over an existing default row keeps its saved API-token fields", async () => {
    const defaultRow = getDefaultCredential("integration", "atlassian")!;
    updateCredential(defaultRow.id, {
      params: { ...getIntegrationRaw("atlassian")!, email: "ada@acme.test", api_token: "pat-1" },
    });
    const { json } = await startFlow({ client_id: "cid-2", client_secret: "sec-2" });
    await runCallback(`code=abc&state=${json.state}`);
    expect(getIntegrationRaw("atlassian")).toMatchObject({
      email: "ada@acme.test", api_token: "pat-1", client_id: "cid-2", refresh_token: "rt-1",
    });
  });
});
