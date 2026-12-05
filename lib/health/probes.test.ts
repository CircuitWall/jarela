import { describe, it, expect, beforeEach, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const tmpRoot = mkdtempSync(join(tmpdir(), "jarela-test-health-probes-"));
process.env.JARELA_DB_DIR = tmpRoot;
process.on("exit", () => {
  try { rmSync(tmpRoot, { recursive: true, force: true }); } catch { /* */ }
});

const { saveIntegration, deleteIntegration, clearDynamicIntegrations } = await import("@/lib/stores/integrations");
const { createCredential } = await import("@/lib/stores/credentials");
const { upsertModelConfig, listModelConfigs, deleteModelConfig } = await import("@/lib/stores/model-config");
const { storeOAuthToken, clearStoredOAuthToken } = await import("@/lib/providers/github-copilot-auth");
const {
  probeAtlassian, probeJiraAlign, probeGmail,
  probeOutlook, probeICloud, probeGithubCopilot, probeClaudeCode, probeOpenAICodex, __testing,
  listProbes, probeLabel, probeCategory, isIntegrationProbe, runProbe,
} = await import("./probes");

// Atlassian Cloud IDs are UUIDs; the store and the probe both reject anything else.
const CLOUD_ID = "1324a887-45db-1bf4-1e99-ef0ff456d421";

const probeFirecrawl = () => runProbe("firecrawl");
const probeGithub = () => runProbe("github");
const probeGoogle = () => runProbe("google");
const probeAnthropic = () => runProbe("anthropic");
const probeOpenAI = () => runProbe("openai");
const probeOpenRouter = () => runProbe("openrouter");
const probeDeepseek = () => runProbe("deepseek");
const probeCohere = () => runProbe("cohere");

type FetchHandler = (input: RequestInfo | URL, init?: RequestInit) => Response | Promise<Response>;

function mockFetch(responder: FetchHandler): void {
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => responder(input, init)));
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

function wipe(): void {
  clearDynamicIntegrations();
  for (const k of ["atlassian", "jira_align", "firecrawl", "github", "google", "gmail", "outlook", "icloud", "anthropic", "openai", "openrouter", "deepseek", "cohere", "github-copilot", "claude-code", "openai-codex"]) {
    deleteIntegration(k);
  }
  clearStoredOAuthToken();
  for (const cfg of listModelConfigs()) if (cfg.provider === "github-copilot") deleteModelConfig(cfg.name);
  delete process.env.ANTHROPIC_API_KEY;
  delete process.env.ANTHROPIC_AUTH_TOKEN;
  delete process.env.ANTHROPIC_BASE_URL;
  delete process.env.ANTHROPIC_DEFAULT_OPUS_MODEL;
  delete process.env.ANTHROPIC_DEFAULT_SONNET_MODEL;
  delete process.env.ANTHROPIC_DEFAULT_HAIKU_MODEL;
  delete process.env.JARELA_CLAUDE_BIN;
  delete process.env.OPENAI_API_KEY;
  delete process.env.OPENROUTER_API_KEY;
  delete process.env.DEEPSEEK_API_KEY;
  delete process.env.COHERE_API_KEY;
  delete process.env.ATLASSIAN_URL;
  delete process.env.ATLASSIAN_EMAIL;
  delete process.env.ATLASSIAN_API_TOKEN;
  delete process.env.ATLASSIAN_CLOUD_ID;
  delete process.env.GITHUB_TOKEN;
  delete process.env.GH_TOKEN;
  delete process.env.FIRECRAWL_API_KEY;
  delete process.env.JIRA_ALIGN_URL;
  delete process.env.JIRA_ALIGN_TOKEN;
  delete process.env.OUTLOOK_CLIENT_ID;
  delete process.env.OUTLOOK_CLIENT_SECRET;
  delete process.env.OUTLOOK_REFRESH_TOKEN;
}

describe("health probes", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    wipe();
  });

  // ── headline classification ──

  it("reports unconfigured when no credentials are saved", async () => {
    const r = await probeAtlassian();
    expect(r.ok).toBe(false);
    expect(r.status).toBe("unconfigured");
  });

  it("auth_failed maps 401 to a clear actionable message", async () => {
    saveIntegration("atlassian", { url: "https://example.atlassian.net", email: "a@b", api_token: "bad" });
    mockFetch(() => new Response("nope", { status: 401 }));
    const r = await probeAtlassian();
    expect(r.ok).toBe(false);
    expect(r.status).toBe("auth_failed");
    expect(String(r.error)).toMatch(/Regenerate|API token/i);
  });

  it("transient classifies network errors", async () => {
    saveIntegration("github", { token: "ghp_abc" });
    mockFetch(() => { throw new Error("ECONNRESET"); });
    const r = await probeGithub();
    expect(r.ok).toBe(false);
    expect(r.status).toBe("transient");
    expect(String(r.error)).toMatch(/could not reach its endpoint/i);
  });

  it("preserves cause details when the Atlassian endpoint cannot be reached", async () => {
    saveIntegration("atlassian", { url: "https://example.atlassian.net", email: "synthetic@example.test", api_token: "synthetic-token" });
    const cause = Object.assign(new Error("Synthetic connection reset"), { code: "ECONNRESET" });
    mockFetch(() => { throw new Error("fetch failed", { cause }); });
    expect(await probeAtlassian()).toMatchObject({
      ok: false, status: "transient", error: "fetch failed: Synthetic connection reset (ECONNRESET)",
    });
  });

  it("ok on a 200 from the vendor", async () => {
    saveIntegration("anthropic", { api_key: "sk-ant-xxx" });
    mockFetch(() => jsonResponse({ data: [{ id: "claude-3-opus" }] }));
    const r = await probeAnthropic();
    expect(r.ok).toBe(true);
    expect(r.status).toBe("ok");
    expect(r.detail?.models).toBe(1);
  });

  it("429 is treated as transient (not auth) so the runner won't suggest regenerating the key", async () => {
    saveIntegration("anthropic", { api_key: "sk-ant-xxx" });
    mockFetch(() => new Response("rate limited", { status: 429 }));
    const r = await probeAnthropic();
    expect(r.ok).toBe(false);
    expect(r.status).toBe("transient");
  });

  // ── per-probe branch coverage ──

  describe("atlassian", () => {
    beforeEach(() => saveIntegration("atlassian", { url: "https://example.atlassian.net", email: "a@b", api_token: "ok" }));
    it("ok", async () => {
      mockFetch(() => jsonResponse({ displayName: "Andre", emailAddress: "a@b", accountId: "x" }));
      expect((await probeAtlassian()).status).toBe("ok");
    });
    it("403 is auth_failed", async () => {
      mockFetch(() => new Response("forbidden", { status: 403 }));
      expect((await probeAtlassian()).status).toBe("auth_failed");
    });
    it("429 transient", async () => {
      mockFetch(() => new Response("", { status: 429 }));
      expect((await probeAtlassian()).status).toBe("transient");
    });
    it("500 error", async () => {
      mockFetch(() => new Response("boom", { status: 500 }));
      expect((await probeAtlassian()).status).toBe("error");
    });
    it("checks both products and routes scoped tokens to each product gateway", async () => {
      saveIntegration("atlassian", {
        url: "https://example.atlassian.net", email: "a@b", api_token: "ok", cloud_id: CLOUD_ID,
      });
      const urls: string[] = [];
      mockFetch((input) => {
        urls.push(String(input));
        return jsonResponse(urls.length === 1
          ? { displayName: "Test", emailAddress: "a@b", accountId: "x" }
          : { results: [] });
      });
      const result = await probeAtlassian();
      expect(result.status).toBe("ok");
      expect(result.detail?.confluenceAccess).toBe(true);
      expect(urls).toEqual([
        `https://api.atlassian.com/ex/jira/${CLOUD_ID}/rest/api/3/myself`,
        `https://api.atlassian.com/ex/confluence/${CLOUD_ID}/wiki/api/v2/spaces?limit=1`,
      ]);
    });
    it("does not report healthy when Confluence access is denied", async () => {
      let requestCount = 0;
      mockFetch(() => {
        requestCount++;
        return requestCount === 1
          ? jsonResponse({ displayName: "Test", emailAddress: "a@b", accountId: "x" })
          : new Response("forbidden", { status: 403 });
      });
      const result = await probeAtlassian();
      expect(result.status).toBe("auth_failed");
      expect(result.error).toMatch(/Confluence/);
    });
    it("refreshes an OAuth connection and probes both products with the Bearer token", async () => {
      saveIntegration("atlassian", {
        client_id: "cid",
        client_secret: "sec",
        refresh_token: "rt",
        cloud_id: CLOUD_ID,
        url: "https://example.atlassian.net",
      });
      const urls: string[] = [];
      const authHeaders: string[] = [];
      mockFetch((input, init) => {
        urls.push(String(input));
        authHeaders.push(new Headers(init?.headers).get("Authorization") ?? "");
        if (String(input).startsWith("https://auth.atlassian.com/")) {
          return jsonResponse({ access_token: "tok-oauth", expires_in: 3600 });
        }
        return jsonResponse(urls.filter((u) => !u.startsWith("https://auth.atlassian.com/")).length === 1
          ? { displayName: "Test", emailAddress: "a@b", accountId: "x" }
          : { results: [] });
      });
      const result = await probeAtlassian();
      expect(result.status).toBe("ok");
      expect(result.detail?.confluenceAccess).toBe(true);
      expect(urls.filter((u) => u.startsWith("https://api.atlassian.com/ex/"))).toEqual([
        `https://api.atlassian.com/ex/jira/${CLOUD_ID}/rest/api/3/myself`,
        `https://api.atlassian.com/ex/confluence/${CLOUD_ID}/wiki/api/v2/spaces?limit=1`,
      ]);
      for (const h of authHeaders.filter((x) => x.startsWith("Bearer"))) {
        expect(h).toBe("Bearer tok-oauth");
      }
    });

    describe("cloud id handling", () => {
      const JIRA_ME = `https://api.atlassian.com/ex/jira/${CLOUD_ID}/rest/api/3/myself`;

      // Rows saved before the store validated Cloud IDs, and named credentials,
      // can still hold any string, so seed the row directly.
      function seedRow(params: Record<string, string>, authMethod: "api_key" | "oauth" = "api_key"): void {
        deleteIntegration("atlassian");
        createCredential({
          id: "integration-atlassian", type: "integration", provider: "atlassian", auth_method: authMethod,
          params: { url: "https://example.atlassian.net", email: "a@b", api_token: "tok", ...params },
        });
      }

      it("explains a Cloud ID that is not a UUID without calling Atlassian", async () => {
        seedRow({ cloud_id: "VA6PEVKfHrZuzI6P6qyUlVQjh3a7ABzS" });
        mockFetch(() => jsonResponse({}));
        const r = await probeAtlassian();
        expect(r.status).toBe("auth_failed");
        expect(String(r.error)).toContain('"VA6PEVKfHrZuzI6P6qyUlVQjh3a7ABzS"');
        expect(String(r.error)).toContain("UUID");
        expect(String(r.error)).toContain("/_edge/tenant_info");
        expect(String(r.error)).toContain("unless you use a scoped API token");
        expect(fetch).not.toHaveBeenCalled();
      });

      it("explains a gateway 404 for a PAT with a well-formed but unknown Cloud ID", async () => {
        seedRow({ cloud_id: CLOUD_ID });
        mockFetch(() => new Response('{"status":404,"error":"Not Found"}', { status: 404 }));
        const r = await probeAtlassian();
        expect(r.status).toBe("auth_failed");
        expect(String(r.error)).toContain(`Jira could not find Cloud ID ${CLOUD_ID}`);
        expect(String(r.error)).toContain("leave Cloud ID empty unless you use a scoped API token");
        expect(String(r.error)).not.toContain("Jira 404");
      });

      it("tells a PAT user that the gateway only accepts scoped tokens when it returns 401", async () => {
        seedRow({ cloud_id: CLOUD_ID });
        mockFetch((input) => new Response("nope", { status: String(input) === JIRA_ME ? 401 : 200 }));
        const r = await probeAtlassian();
        expect(r.status).toBe("auth_failed");
        expect(String(r.error)).toMatch(/API token/);
        expect(String(r.error)).toContain("only accepts scoped API tokens");
        expect(String(r.error)).toContain("leave Cloud ID empty");
      });

      it("names Confluence when the Confluence gateway call is the one that 404s", async () => {
        seedRow({ cloud_id: CLOUD_ID });
        mockFetch((input) => String(input) === JIRA_ME
          ? jsonResponse({ displayName: "T", emailAddress: "a@b", accountId: "x" })
          : new Response("", { status: 404 }));
        const r = await probeAtlassian();
        expect(r.status).toBe("auth_failed");
        expect(String(r.error)).toContain(`Confluence could not find Cloud ID ${CLOUD_ID}`);
      });

      it("keeps the generic 404 and 401 messages when no Cloud ID is saved", async () => {
        seedRow({});
        mockFetch(() => new Response("missing", { status: 404 }));
        expect(await probeAtlassian()).toMatchObject({ status: "error", error: "Jira 404: missing" });
        mockFetch(() => new Response("nope", { status: 401 }));
        const r = await probeAtlassian();
        expect(r.status).toBe("auth_failed");
        expect(String(r.error)).not.toMatch(/Cloud ID/);
      });

      it("suggests reconnecting, not clearing the Cloud ID, for an OAuth connection whose site is gone", async () => {
        // An OAuth-only row: with an API token saved too, the API token wins (ADR-0138, ADR-0139).
        deleteIntegration("atlassian");
        createCredential({
          id: "integration-atlassian", type: "integration", provider: "atlassian", auth_method: "oauth",
          params: { client_id: "cid", client_secret: "sec", refresh_token: "rt", cloud_id: CLOUD_ID, url: "https://example.atlassian.net" },
        });
        mockFetch((input) => String(input).startsWith("https://auth.atlassian.com/")
          ? jsonResponse({ access_token: "tok-oauth-404", expires_in: 3600 })
          : new Response("", { status: 404 }));
        const r = await probeAtlassian();
        expect(r.status).toBe("auth_failed");
        expect(String(r.error)).toContain(`Jira could not find Cloud ID ${CLOUD_ID}`);
        expect(String(r.error)).toContain("Connect Atlassian");
        expect(String(r.error)).not.toContain("scoped API token");
      });
    });
  });

  describe("jira_align", () => {
    it("unconfigured", async () => {
      expect((await probeJiraAlign()).status).toBe("unconfigured");
    });
    it("403 reads as ok with note (token authed but no read scope)", async () => {
      saveIntegration("jira_align", { url: "https://acme.jiraalign.com", api_token: "t" });
      mockFetch(() => new Response("forbidden", { status: 403 }));
      const r = await probeJiraAlign();
      expect(r.status).toBe("ok");
      expect(String(r.detail?.note)).toMatch(/no read access/i);
    });
    it("401 is auth_failed", async () => {
      saveIntegration("jira_align", { url: "https://acme.jiraalign.com", api_token: "t" });
      mockFetch(() => new Response("nope", { status: 401 }));
      expect((await probeJiraAlign()).status).toBe("auth_failed");
    });
    it("429 transient", async () => {
      saveIntegration("jira_align", { url: "https://acme.jiraalign.com", api_token: "t" });
      mockFetch(() => new Response("", { status: 429 }));
      expect((await probeJiraAlign()).status).toBe("transient");
    });
    it("ok", async () => {
      saveIntegration("jira_align", { url: "https://acme.jiraalign.com", api_token: "t" });
      mockFetch(() => jsonResponse({ items: [{ id: 1 }] }));
      const r = await probeJiraAlign();
      expect(r.status).toBe("ok");
      expect(r.detail?.sample_programs).toBe(1);
    });
    it("500 error", async () => {
      saveIntegration("jira_align", { url: "https://acme.jiraalign.com", api_token: "t" });
      mockFetch(() => new Response("boom", { status: 500 }));
      expect((await probeJiraAlign()).status).toBe("error");
    });
    it("network throw is transient", async () => {
      saveIntegration("jira_align", { url: "https://acme.jiraalign.com", api_token: "t" });
      mockFetch(() => { throw new Error("ETIMEDOUT"); });
      expect((await probeJiraAlign()).status).toBe("transient");
    });
  });

  describe("github", () => {
    it("unconfigured", async () => {
      expect((await probeGithub()).status).toBe("unconfigured");
    });
    it("ok", async () => {
      saveIntegration("github", { token: "ghp" });
      mockFetch(() => jsonResponse({ login: "andre", name: "Andre", type: "User" }));
      const r = await probeGithub();
      expect(r.status).toBe("ok");
      expect(r.detail?.login).toBe("andre");
    });
    it("403 auth_failed", async () => {
      saveIntegration("github", { token: "ghp" });
      mockFetch(() => new Response("", { status: 403 }));
      expect((await probeGithub()).status).toBe("auth_failed");
    });
    it("429 transient", async () => {
      saveIntegration("github", { token: "ghp" });
      mockFetch(() => new Response("", { status: 429 }));
      expect((await probeGithub()).status).toBe("transient");
    });
    it("500 error", async () => {
      saveIntegration("github", { token: "ghp" });
      mockFetch(() => new Response("boom", { status: 500 }));
      expect((await probeGithub()).status).toBe("error");
    });
  });

  describe("firecrawl", () => {
    it("unconfigured", async () => {
      expect((await probeFirecrawl()).status).toBe("unconfigured");
    });
    it("checks the read-only team credit endpoint using the stored key", async () => {
      saveIntegration("firecrawl", { api_key: "fc-test" });
      const calls: Array<{ input: RequestInfo | URL; init?: RequestInit }> = [];
      mockFetch((input, init) => {
        calls.push({ input, init });
        return jsonResponse({ success: true, data: { remainingCredits: 12, planCredits: 100 } });
      });

      const result = await probeFirecrawl();
      expect(result).toMatchObject({ ok: true, status: "ok", detail: { remainingCredits: 12, planCredits: 100 } });
      expect(calls).toHaveLength(1);
      expect(calls[0].input).toBe("https://api.firecrawl.dev/v2/team/credit-usage");
      expect(calls[0].init).toMatchObject({
        headers: { Authorization: "Bearer fc-test", Accept: "application/json" },
      });
    });
    it("uses FIRECRAWL_API_KEY when no stored key is present", async () => {
      process.env.FIRECRAWL_API_KEY = "fc-env-test";
      let authorization = "";
      mockFetch((_input, init) => {
        authorization = (init?.headers as Record<string, string> | undefined)?.Authorization ?? "";
        return jsonResponse({ success: true, data: { remainingCredits: 3 } });
      });

      expect((await probeFirecrawl()).status).toBe("ok");
      expect(authorization).toBe("Bearer fc-env-test");
    });
    it("classifies rejected keys, rate limits, and missing credit records safely", async () => {
      saveIntegration("firecrawl", { api_key: "fc-test" });
      mockFetch(() => new Response("invalid", { status: 401 }));
      expect((await probeFirecrawl()).status).toBe("auth_failed");

      mockFetch(() => new Response("rate limited", { status: 429 }));
      expect((await probeFirecrawl()).status).toBe("transient");

      mockFetch(() => new Response("not found", { status: 404 }));
      expect(await probeFirecrawl()).toMatchObject({
        ok: true,
        status: "ok",
        detail: { httpStatus: 404 },
      });
    });
  });

  describe("google", () => {
    it("unconfigured", async () => {
      expect((await probeGoogle()).status).toBe("unconfigured");
    });
    it("ok", async () => {
      saveIntegration("google", { api_key: "k" });
      mockFetch(() => jsonResponse({ models: [] }));
      expect((await probeGoogle()).status).toBe("ok");
    });
    it("400 auth_failed", async () => {
      saveIntegration("google", { api_key: "k" });
      mockFetch(() => new Response("invalid", { status: 400 }));
      expect((await probeGoogle()).status).toBe("auth_failed");
    });
    it("429 transient", async () => {
      saveIntegration("google", { api_key: "k" });
      mockFetch(() => new Response("", { status: 429 }));
      expect((await probeGoogle()).status).toBe("transient");
    });
    it("500 error", async () => {
      saveIntegration("google", { api_key: "k" });
      mockFetch(() => new Response("boom", { status: 500 }));
      expect((await probeGoogle()).status).toBe("error");
    });
    it("network throw is transient", async () => {
      saveIntegration("google", { api_key: "k" });
      mockFetch(() => { throw new Error("ECONNRESET"); });
      expect((await probeGoogle()).status).toBe("transient");
    });
  });

  describe("gmail", () => {
    function gmailCreds(): void {
      saveIntegration("gmail", { client_id: "cid", client_secret: "sec", refresh_token: "rt" });
    }
    it("unconfigured", async () => {
      expect((await probeGmail()).status).toBe("unconfigured");
    });
    it("refresh-token 400 is auth_failed", async () => {
      gmailCreds();
      mockFetch(() => new Response("invalid_grant", { status: 400 }));
      const r = await probeGmail();
      expect(r.status).toBe("auth_failed");
      expect(String(r.error)).toMatch(/OAuth setup|refresh token/i);
    });
    it("refresh-token 500 is error", async () => {
      gmailCreds();
      mockFetch(() => new Response("boom", { status: 500 }));
      expect((await probeGmail()).status).toBe("error");
    });
    it("missing access_token in token response is error", async () => {
      gmailCreds();
      mockFetch(() => jsonResponse({}));
      const r = await probeGmail();
      expect(r.status).toBe("error");
      expect(String(r.error)).toMatch(/access_token/);
    });
    it("ok end-to-end (token + labels both succeed)", async () => {
      gmailCreds();
      let calls = 0;
      mockFetch(() => {
        calls += 1;
        if (calls === 1) return jsonResponse({ access_token: "at" });
        return jsonResponse({ labels: [{ id: "1", name: "INBOX" }] });
      });
      const r = await probeGmail();
      expect(r.status).toBe("ok");
      expect(r.detail?.labels).toBe(1);
    });
    it("labels 401 is auth_failed", async () => {
      gmailCreds();
      let calls = 0;
      mockFetch(() => {
        calls += 1;
        if (calls === 1) return jsonResponse({ access_token: "at" });
        return new Response("nope", { status: 401 });
      });
      expect((await probeGmail()).status).toBe("auth_failed");
    });
    it("labels 429 is transient", async () => {
      gmailCreds();
      let calls = 0;
      mockFetch(() => {
        calls += 1;
        if (calls === 1) return jsonResponse({ access_token: "at" });
        return new Response("", { status: 429 });
      });
      expect((await probeGmail()).status).toBe("transient");
    });
    it("labels 500 is error", async () => {
      gmailCreds();
      let calls = 0;
      mockFetch(() => {
        calls += 1;
        if (calls === 1) return jsonResponse({ access_token: "at" });
        return new Response("boom", { status: 500 });
      });
      expect((await probeGmail()).status).toBe("error");
    });
    it("network throw is transient", async () => {
      gmailCreds();
      mockFetch(() => { throw new Error("ECONNRESET"); });
      expect((await probeGmail()).status).toBe("transient");
    });
  });

  describe("outlook", () => {
    function outlookCreds(): void {
      saveIntegration("outlook", { client_id: "cid", client_secret: "sec", refresh_token: "rt" });
    }
    it("unconfigured", async () => {
      expect((await probeOutlook()).status).toBe("unconfigured");
    });
    it("token refresh failure surfaces as auth_failed", async () => {
      outlookCreds();
      mockFetch(() => new Response("invalid_grant", { status: 400 }));
      const r = await probeOutlook();
      expect(r.status).toBe("auth_failed");
    });
    it("ok end-to-end", async () => {
      // Unique refresh_token per test so the in-process MS access-token cache
      // (keyed off refresh_token.slice(0, 20)) does not bleed across tests.
      saveIntegration("outlook", { client_id: "cid", client_secret: "sec", refresh_token: "rt-ok-aaaaaaaaaaaaaaaaa" });
      let calls = 0;
      mockFetch(() => {
        calls += 1;
        if (calls === 1) return jsonResponse({ access_token: "at", expires_in: 3600 });
        return jsonResponse({ displayName: "Andre", mail: "a@b" });
      });
      const r = await probeOutlook();
      expect(r.status).toBe("ok");
      expect(r.detail?.displayName).toBe("Andre");
    });
    it("graph 429 is transient", async () => {
      saveIntegration("outlook", { client_id: "cid", client_secret: "sec", refresh_token: "rt-429-bbbbbbbbbbbbbbbbb" });
      let calls = 0;
      mockFetch(() => {
        calls += 1;
        if (calls === 1) return jsonResponse({ access_token: "at2", expires_in: 3600 });
        return new Response("", { status: 429 });
      });
      expect((await probeOutlook()).status).toBe("transient");
    });
    it("graph 500 is error", async () => {
      saveIntegration("outlook", { client_id: "cid", client_secret: "sec", refresh_token: "rt-500-ccccccccccccccccc" });
      let calls = 0;
      mockFetch(() => {
        calls += 1;
        if (calls === 1) return jsonResponse({ access_token: "at3", expires_in: 3600 });
        return new Response("boom", { status: 500 });
      });
      expect((await probeOutlook()).status).toBe("error");
    });
  });

  describe("icloud", () => {
    function icloudCreds(): void {
      saveIntegration("icloud", { apple_id: "jappleseed@icloud.com", app_password: "abcd-efgh-ijkl-mnop" });
    }
    it("unconfigured", async () => {
      expect((await probeICloud()).status).toBe("unconfigured");
    });
    it("ok on 207 Multi-Status", async () => {
      icloudCreds();
      mockFetch(() => new Response("<d:multistatus xmlns:d=\"DAV:\"/>", { status: 207 }));
      const r = await probeICloud();
      expect(r.status).toBe("ok");
    });
    it("401 auth_failed", async () => {
      icloudCreds();
      mockFetch(() => new Response("", { status: 401 }));
      expect((await probeICloud()).status).toBe("auth_failed");
    });
    it("429 transient", async () => {
      icloudCreds();
      mockFetch(() => new Response("", { status: 429 }));
      expect((await probeICloud()).status).toBe("transient");
    });
    it("500 error", async () => {
      icloudCreds();
      mockFetch(() => new Response("boom", { status: 500 }));
      expect((await probeICloud()).status).toBe("error");
    });
    it("network throw transient", async () => {
      icloudCreds();
      mockFetch(() => { throw new Error("ECONNRESET"); });
      expect((await probeICloud()).status).toBe("transient");
    });
    it("strips dashes and whitespace from app_password before basic auth", async () => {
      saveIntegration("icloud", { apple_id: "jappleseed@icloud.com", app_password: "abcd-efgh-ijkl-mnop" });
      let authHeader = "";
      mockFetch((_input, init) => {
        authHeader = String((init?.headers as Record<string, string> | undefined)?.Authorization ?? "");
        return new Response("", { status: 207 });
      });
      await probeICloud();
      const expected = "Basic " + Buffer.from("jappleseed@icloud.com:abcdefghijklmnop").toString("base64");
      expect(authHeader).toBe(expected);
    });
  });

  describe("anthropic", () => {
    beforeEach(() => saveIntegration("anthropic", { api_key: "k" }));
    it("403 auth_failed", async () => {
      mockFetch(() => new Response("", { status: 403 }));
      expect((await probeAnthropic()).status).toBe("auth_failed");
    });
    it("500 error", async () => {
      mockFetch(() => new Response("", { status: 500 }));
      expect((await probeAnthropic()).status).toBe("error");
    });
    it("network throw transient", async () => {
      mockFetch(() => { throw new Error("ECONNRESET"); });
      expect((await probeAnthropic()).status).toBe("transient");
    });
  });

  describe("openai", () => {
    it("unconfigured", async () => {
      expect((await probeOpenAI()).status).toBe("unconfigured");
    });
    it("reads from the integration store first", async () => {
      saveIntegration("openai", { api_key: "sk-store" });
      mockFetch(() => jsonResponse({ data: [{ id: "gpt-4o" }] }));
      expect((await probeOpenAI()).status).toBe("ok");
    });
    it("falls back to OPENAI_API_KEY env var", async () => {
      process.env.OPENAI_API_KEY = "sk-env";
      mockFetch(() => jsonResponse({ data: [{ id: "gpt-4o" }] }));
      expect((await probeOpenAI()).status).toBe("ok");
    });
    it("401 auth_failed", async () => {
      process.env.OPENAI_API_KEY = "sk-x";
      mockFetch(() => new Response("", { status: 401 }));
      expect((await probeOpenAI()).status).toBe("auth_failed");
    });
    it("429 transient", async () => {
      process.env.OPENAI_API_KEY = "sk-x";
      mockFetch(() => new Response("", { status: 429 }));
      expect((await probeOpenAI()).status).toBe("transient");
    });
    it("500 error", async () => {
      process.env.OPENAI_API_KEY = "sk-x";
      mockFetch(() => new Response("", { status: 500 }));
      expect((await probeOpenAI()).status).toBe("error");
    });
    it("ok", async () => {
      process.env.OPENAI_API_KEY = "sk-x";
      mockFetch(() => jsonResponse({ data: [{ id: "gpt-4" }, { id: "gpt-4o" }] }));
      const r = await probeOpenAI();
      expect(r.status).toBe("ok");
      expect(r.detail?.models).toBe(2);
    });
    it("network throw transient", async () => {
      process.env.OPENAI_API_KEY = "sk-x";
      mockFetch(() => { throw new Error("ECONNRESET"); });
      expect((await probeOpenAI()).status).toBe("transient");
    });
  });

  describe("openrouter", () => {
    it("unconfigured", async () => {
      expect((await probeOpenRouter()).status).toBe("unconfigured");
    });
    it("checks /api/v1/auth/key with bearer auth and reports the key's limit and usage", async () => {
      saveIntegration("openrouter", { api_key: "sk-or-v1-store" });
      const calls: Array<{ input: RequestInfo | URL; init?: RequestInit }> = [];
      mockFetch((input, init) => {
        calls.push({ input, init });
        return jsonResponse({ data: { label: "sk-or-v1-st…", limit: 20, usage: 4.5, is_free_tier: false } });
      });

      const result = await probeOpenRouter();
      expect(result).toMatchObject({
        ok: true,
        status: "ok",
        detail: { httpStatus: 200, label: "sk-or-v1-st…", limit: 20, usage: 4.5, is_free_tier: false },
      });
      expect(calls).toHaveLength(1);
      expect(calls[0].input).toBe("https://openrouter.ai/api/v1/auth/key");
      expect(calls[0].init).toMatchObject({
        headers: { Authorization: "Bearer sk-or-v1-store" },
      });
    });
    it("falls back to OPENROUTER_API_KEY env var", async () => {
      process.env.OPENROUTER_API_KEY = "sk-or-v1-env";
      let authorization = "";
      mockFetch((_input, init) => {
        authorization = (init?.headers as Record<string, string> | undefined)?.Authorization ?? "";
        return jsonResponse({ data: { label: "env-key", is_free_tier: true } });
      });

      expect((await probeOpenRouter()).status).toBe("ok");
      expect(authorization).toBe("Bearer sk-or-v1-env");
    });
    it("401 auth_failed", async () => {
      saveIntegration("openrouter", { api_key: "sk-or-v1-bad" });
      mockFetch(() => new Response("invalid", { status: 401 }));
      expect((await probeOpenRouter()).status).toBe("auth_failed");
    });
    it("429 transient", async () => {
      saveIntegration("openrouter", { api_key: "sk-or-v1-bad" });
      mockFetch(() => new Response("rate limited", { status: 429 }));
      expect((await probeOpenRouter()).status).toBe("transient");
    });
  });

  describe("deepseek", () => {
    it("unconfigured", async () => {
      expect((await probeDeepseek()).status).toBe("unconfigured");
    });
    it("reads from the integration store first", async () => {
      saveIntegration("deepseek", { api_key: "sk-store" });
      mockFetch(() => jsonResponse({ data: [{ id: "deepseek-chat" }] }));
      expect((await probeDeepseek()).status).toBe("ok");
    });
    it("falls back to DEEPSEEK_API_KEY env var", async () => {
      process.env.DEEPSEEK_API_KEY = "sk-env";
      mockFetch(() => jsonResponse({ data: [{ id: "deepseek-chat" }] }));
      expect((await probeDeepseek()).status).toBe("ok");
    });
    it("reports the actual 403 status as auth_failed", async () => {
      process.env.DEEPSEEK_API_KEY = "ds";
      mockFetch(() => new Response("", { status: 403 }));
      const result = await probeDeepseek();
      expect(result.status).toBe("auth_failed");
      expect(result.error).toContain("403");
      expect(result.error).not.toContain("401");
    });
    it("429 transient", async () => {
      process.env.DEEPSEEK_API_KEY = "ds";
      mockFetch(() => new Response("", { status: 429 }));
      expect((await probeDeepseek()).status).toBe("transient");
    });
    it("500 error", async () => {
      process.env.DEEPSEEK_API_KEY = "ds";
      mockFetch(() => new Response("", { status: 500 }));
      expect((await probeDeepseek()).status).toBe("error");
    });
    it("ok", async () => {
      process.env.DEEPSEEK_API_KEY = "ds";
      mockFetch(() => jsonResponse({ data: [{ id: "deepseek-chat" }] }));
      expect((await probeDeepseek()).status).toBe("ok");
    });
    it("does not expose parser details for a non-JSON success response", async () => {
      process.env.DEEPSEEK_API_KEY = "ds";
      mockFetch(() => new Response("\u0000\u0001proxy payload", { status: 200 }));
      const result = await probeDeepseek();
      expect(result.status).toBe("transient");
      expect(result.error).toMatch(/unreadable response \(200\)/);
      expect(result.error).not.toMatch(/Unexpected token/);
    });
    it("network throw transient", async () => {
      process.env.DEEPSEEK_API_KEY = "ds";
      mockFetch(() => { throw new Error("ECONNRESET"); });
      expect((await probeDeepseek()).status).toBe("transient");
    });
  });

  describe("cohere", () => {
    it("unconfigured", async () => {
      expect((await probeCohere()).status).toBe("unconfigured");
    });
    it("reads from the integration store first", async () => {
      saveIntegration("cohere", { api_key: "co-store" });
      mockFetch(() => jsonResponse({ models: [{ name: "command-r" }] }));
      const r = await probeCohere();
      expect(r.status).toBe("ok");
      expect(r.detail?.models).toBe(1);
    });
    it("falls back to COHERE_API_KEY env var", async () => {
      process.env.COHERE_API_KEY = "co-env";
      mockFetch(() => jsonResponse({ models: [] }));
      expect((await probeCohere()).status).toBe("ok");
    });
    it("401 auth_failed", async () => {
      process.env.COHERE_API_KEY = "co";
      mockFetch(() => new Response("", { status: 401 }));
      expect((await probeCohere()).status).toBe("auth_failed");
    });
    it("429 transient", async () => {
      process.env.COHERE_API_KEY = "co";
      mockFetch(() => new Response("", { status: 429 }));
      expect((await probeCohere()).status).toBe("transient");
    });
    it("network throw transient", async () => {
      process.env.COHERE_API_KEY = "co";
      mockFetch(() => { throw new Error("ECONNRESET"); });
      expect((await probeCohere()).status).toBe("transient");
    });
  });

  describe("github-copilot", () => {
    // The sign-in is only managed from a Copilot model's editor, so it counts as configured only while a Copilot model exists.
    const addCopilotModel = () => upsertModelConfig("copilot-test", "github-copilot", "gpt-4o", {}, false);

    it("unconfigured when no oauth token and no PAT", async () => {
      expect((await probeGithubCopilot()).status).toBe("unconfigured");
    });
    it("ignores a stored sign-in that no Copilot model uses, without calling GitHub", async () => {
      storeOAuthToken("gho_orphaned");
      const fetch = vi.fn();
      vi.stubGlobal("fetch", fetch);
      const r = await probeGithubCopilot();
      expect(r.status).toBe("unconfigured");
      expect(String(r.error)).toMatch(/no Copilot model/i);
      expect(fetch).not.toHaveBeenCalled();
    });
    it("stops failing once the last Copilot model is deleted", async () => {
      addCopilotModel();
      storeOAuthToken("gho_bad");
      mockFetch(() => new Response("", { status: 401 }));
      expect((await probeGithubCopilot()).status).toBe("auth_failed");
      deleteModelConfig("copilot-test");
      expect((await probeGithubCopilot()).status).toBe("unconfigured");
    });
    it("oauth token: ok exchanges for session token", async () => {
      addCopilotModel();
      storeOAuthToken("gho_xxx");
      mockFetch(() => jsonResponse({ token: "tok-abc", expires_at: "2030-01-01T00:00:00Z" }));
      const r = await probeGithubCopilot();
      expect(r.status).toBe("ok");
      expect(r.detail?.auth).toBe("oauth");
    });
    it("oauth token: 401 auth_failed", async () => {
      addCopilotModel();
      storeOAuthToken("gho_bad");
      mockFetch(() => new Response("", { status: 401 }));
      expect((await probeGithubCopilot()).status).toBe("auth_failed");
    });
    it("oauth token: 404 surfaces missing subscription", async () => {
      addCopilotModel();
      storeOAuthToken("gho_xxx");
      mockFetch(() => new Response("", { status: 404 }));
      const r = await probeGithubCopilot();
      expect(r.status).toBe("auth_failed");
      expect(String(r.error)).toMatch(/subscription/i);
    });
    it("rejects legacy PAT credentials without probing GitHub Models", async () => {
      saveIntegration("github-copilot", { api_key: "ghp_synthetic" });
      const fetch = vi.fn();
      vi.stubGlobal("fetch", fetch);
      const result = await probeGithubCopilot();
      expect(result.status).toBe("auth_failed");
      expect(result.error).toMatch(/device-flow sign-in/i);
      expect(fetch).not.toHaveBeenCalled();
    });
    it("prefers OAuth token over PAT when both are present", async () => {
      addCopilotModel();
      storeOAuthToken("gho_xxx");
      saveIntegration("github-copilot", { api_key: "ghp_xxx" });
      let firstUrl: string | null = null;
      mockFetch((input) => {
        firstUrl = typeof input === "string" ? input : input.toString();
        return jsonResponse({ token: "sess", expires_at: "2030-01-01T00:00:00Z" });
      });
      await probeGithubCopilot();
      expect(firstUrl).toContain("/copilot_internal/v2/token");
    });
    it("network throw transient", async () => {
      addCopilotModel();
      storeOAuthToken("gho_xxx");
      mockFetch(() => { throw new Error("ECONNRESET"); });
      expect((await probeGithubCopilot()).status).toBe("transient");
    });
  });

  describe("claude-code", () => {
    it("is unconfigured when the CLI cannot be found", async () => {
      vi.spyOn(__testing, "spawnClaudeCodeVersion").mockReturnValue({
        error: Object.assign(new Error("spawn ENOENT"), { code: "ENOENT" }),
      } as unknown as ReturnType<typeof __testing.spawnClaudeCodeVersion>);
      const r = await probeClaudeCode();
      expect(r.status).toBe("unconfigured");
      expect(String(r.error)).toMatch(/CLI not found/i);
    });

    it("reports ok when the CLI exists and no UI-managed key is configured", async () => {
      vi.spyOn(__testing, "spawnClaudeCodeVersion").mockReturnValue({
        status: 0,
        stdout: "2.1.200\n",
        stderr: "",
      } as unknown as ReturnType<typeof __testing.spawnClaudeCodeVersion>);
      const r = await probeClaudeCode();
      expect(r.status).toBe("ok");
      expect(r.detail?.auth).toBe("local-login-or-settings");
      expect(r.detail?.version).toBe("2.1.200");
    });

    it("validates the UI-managed API key when one is saved", async () => {
      saveIntegration("claude-code", { api_key: "sk-ant-ui" });
      vi.spyOn(__testing, "spawnClaudeCodeVersion").mockReturnValue({
        status: 0,
        stdout: "2.1.200\n",
        stderr: "",
      } as unknown as ReturnType<typeof __testing.spawnClaudeCodeVersion>);
      mockFetch(() => jsonResponse({ data: [{ id: "claude-sonnet-4-6" }] }));
      const r = await probeClaudeCode();
      expect(r.status).toBe("ok");
      expect(r.detail?.auth).toBe("api_key");
    });

    it("surfaces auth_failed when the saved API key is rejected", async () => {
      saveIntegration("claude-code", { api_key: "sk-ant-ui" });
      vi.spyOn(__testing, "spawnClaudeCodeVersion").mockReturnValue({
        status: 0,
        stdout: "2.1.200\n",
        stderr: "",
      } as unknown as ReturnType<typeof __testing.spawnClaudeCodeVersion>);
      mockFetch(() => new Response("", { status: 401 }));
      expect((await probeClaudeCode()).status).toBe("auth_failed");
    });

    it("reports auth_token mode when only token auth is configured", async () => {
      saveIntegration("claude-code", { auth_token: "auth-ui" });
      vi.spyOn(__testing, "spawnClaudeCodeVersion").mockReturnValue({
        status: 0,
        stdout: "2.1.200\n",
        stderr: "",
      } as unknown as ReturnType<typeof __testing.spawnClaudeCodeVersion>);
      const r = await probeClaudeCode();
      expect(r.status).toBe("ok");
      expect(r.detail?.auth).toBe("auth_token");
    });
  });

  describe("openai-codex", () => {
    it("is unconfigured when the CLI cannot be found", async () => {
      vi.spyOn(__testing, "spawnCodexLoginStatus").mockReturnValue({
        error: Object.assign(new Error("spawn ENOENT"), { code: "ENOENT" }),
      } as unknown as ReturnType<typeof __testing.spawnCodexLoginStatus>);
      const result = await probeOpenAICodex();
      expect(result.status).toBe("unconfigured");
      expect(result.error).toMatch(/CLI not found/i);
    });

    it("reports ChatGPT login status from the local CLI", async () => {
      saveIntegration("openai-codex", { cli_path: "codex" });
      vi.spyOn(__testing, "spawnCodexLoginStatus").mockReturnValue({
        status: 0,
        stdout: "Logged in using ChatGPT\n",
        stderr: "",
      } as unknown as ReturnType<typeof __testing.spawnCodexLoginStatus>);
      const result = await probeOpenAICodex();
      expect(result).toMatchObject({ ok: true, status: "ok", detail: { auth: "chatgpt-or-api-key", status: "Logged in using ChatGPT" } });
    });
  });

  describe("registry helpers", () => {
    it("lists every probe with a label and category", () => {
      const names = listProbes();
      expect(names.length).toBe(16);
      for (const n of names) {
        expect(typeof probeLabel(n)).toBe("string");
        expect(["integration", "llm"]).toContain(probeCategory(n));
      }
    });
    it("isIntegrationProbe is true for known integration names", () => {
      expect(isIntegrationProbe("github")).toBe(true);
      expect(isIntegrationProbe("atlassian")).toBe(true);
      expect(isIntegrationProbe("firecrawl")).toBe(true);
      expect(isIntegrationProbe("openrouter")).toBe(true);
      expect(isIntegrationProbe("cohere")).toBe(true);
      expect(isIntegrationProbe("github-copilot")).toBe(true);
      expect(isIntegrationProbe("claude-code")).toBe(true);
      expect(isIntegrationProbe("openai-codex")).toBe(true);
      expect(isIntegrationProbe("nonsense")).toBe(false);
    });
    it("runProbe dispatches by name", async () => {
      const r = await runProbe("github");
      expect(r.status).toBe("unconfigured");
    });
  });
});
