import { describe, it, expect, beforeEach, afterAll } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const tmpRoot = mkdtempSync(join(tmpdir(), "jarela-test-integrations-store-"));
process.env.JARELA_DB_DIR = tmpRoot;

// Boot the db once so the credentials table + migration helpers are wired
// before any of the store helpers are touched.
const { getDb } = await import("@/lib/db");
const {
  saveIntegration,
  getIntegrationStatus,
  getIntegrationRaw,
  getIntegrationRawById,
  listIntegrations,
  deleteIntegration,
  isKnownIntegration,
  isAnyKnownIntegration,
  registerDynamicIntegration,
  clearDynamicIntegrations,
  SECRET_MASK,
  INTEGRATIONS,
} = await import("./integrations");
const { createCredential, listCredentials, setDefaultCredential } = await import("./credentials");
const { runWithToolCredentialContext } = await import("@/lib/security/credential-context");
const { invalidCloudIdMessage } = await import("@/lib/integrations/atlassian-cloud-id");
const {
  recordCredentialFailure,
  recordCredentialSuccess,
  __resetCredentialHealthForTests,
} = await import("./integration-health");

function wipeAll(): void {
  const db = getDb();
  db.exec("DELETE FROM credentials WHERE type='integration'");
  db.exec("DELETE FROM memory_store WHERE namespace IN ('integrations', 'integration_health')");
  __resetCredentialHealthForTests();
}

afterAll(() => {
  try { rmSync(tmpRoot, { recursive: true, force: true }); } catch { /* */ }
});

describe("integrations store (credentials-backed)", () => {
  beforeEach(() => wipeAll());

  // Tabular round-trip — saves the canonical shape for each known
  // integration and asserts getIntegrationRaw returns it byte-for-byte.
  // If the credentials backing ever drops or coerces a field, this
  // breaks on the first user to upgrade. Single most important guard.
  const fixtures: Array<{ name: string; value: Record<string, string> }> = [
    { name: "anthropic", value: { api_key: "sk-ant-roundtrip" } },
    {
      name: "claude-code",
      value: {
        cli_path: "/opt/homebrew/bin/claude",
        api_key: "sk-ant-cc",
        auth_token: "auth_cc",
        base_url: "https://anthropic.proxy.internal",
        default_opus_model: "claude-opus-custom",
        default_sonnet_model: "claude-sonnet-custom",
        default_haiku_model: "claude-haiku-custom",
        default_model: "sonnet",
        default_tools: "Read,Grep,WebSearch",
        default_add_dirs: "/tmp/a, /tmp/b",
        default_permission_mode: "dontAsk",
        default_background: "true",
        default_timeout_seconds: "900",
        default_sync_memory: "both",
        default_escalate_questions: "true",
      },
    },
    { name: "google", value: { api_key: "AIza-roundtrip" } },
    { name: "openrouter", value: { api_key: "sk-or-v1-roundtrip" } },
    { name: "openai-codex", value: { cli_path: "codex" } },
    { name: "github", value: { token: "ghp_roundtrip" } },
    { name: "atlassian", value: { url: "https://r.atlassian.net", email: "r@r.io", api_token: "ATATT-roundtrip" } },
    { name: "jira_align", value: { url: "https://r.jiraalign.com", api_token: "eyJ-roundtrip" } },
    { name: "gmail", value: { client_id: "r.apps.googleusercontent.com", client_secret: "GOCSPX-roundtrip", refresh_token: "1//roundtrip" } },
    { name: "outlook", value: { client_id: "00000000-0000-0000-0000-000000000099", client_secret: "abc~roundtrip", refresh_token: "0.AXoA-roundtrip" } },
    { name: "icloud", value: { apple_id: "apple-account@example.com", app_password: "synthetic-app-password", mail_address: "synthetic@icloud.com" } },
  ];

  for (const f of fixtures) {
    it(`save → getIntegrationRaw preserves every field for ${f.name}`, () => {
      const r = saveIntegration(f.name, f.value);
      expect("error" in r ? r.error : null).toBeNull();
      const raw = getIntegrationRaw(f.name);
      expect(raw).toEqual(f.value);
    });
  }

  it("defines OpenRouter as an LLM integration focused on a single API key", () => {
    const def = INTEGRATIONS.openrouter;
    expect(def.label).toBe("OpenRouter");
    expect(def.category).toBe("llm");
    expect(def.fields).toEqual([
      { key: "api_key", label: "API key", placeholder: "sk-or-v1-…", secret: true, required: true },
    ]);
    expect(def.description).toMatch(/chat, embedding, speech, and image models/i);
    expect(def.description).toContain("openrouter.ai → Keys");
  });

  it("validates OpenRouter keys against /api/v1/auth/key with bearer auth and an env fallback", () => {
    const probe = INTEGRATIONS.openrouter.probe;
    expect(probe.endpoint).toBe("https://openrouter.ai/api/v1/auth/key");
    expect(probe.credentialField).toBe("api_key");
    expect(probe.auth).toEqual({ type: "bearer" });
    expect(probe.env).toBe("OPENROUTER_API_KEY");
    expect(probe.responseDetails).toEqual({
      label: { path: "data.label" },
      limit: { path: "data.limit" },
      usage: { path: "data.usage" },
      is_free_tier: { path: "data.is_free_tier" },
    });
  });

  it("returns SECRET_MASK on getIntegrationStatus for secret fields", () => {
    saveIntegration("atlassian", { url: "https://a.atlassian.net", email: "a@a", api_token: "ATATT-secret" });
    const status = getIntegrationStatus("atlassian")!;
    expect(status.values.email).toBe("a@a");
    expect(status.values.url).toBe("https://a.atlassian.net");
    expect(status.values.api_token).toBe(SECRET_MASK);
  });

  it("keeps the Atlassian OAuth app client id and secret next to the API-token fields", () => {
    // Without these fields the card has nowhere to enter the OAuth app
    // credentials and saveIntegration() would drop them.
    const r = saveIntegration("atlassian", {
      url: "https://a.atlassian.net", email: "a@a", api_token: "ATATT-secret",
      client_id: "synthetic-client-id", client_secret: "synthetic-client-secret",
    });
    expect("error" in r ? r.error : null).toBeNull();
    const status = getIntegrationStatus("atlassian")!;
    expect(status.values.client_id).toBe("synthetic-client-id");
    expect(status.values.client_secret).toBe(SECRET_MASK);
    // Re-saving with the masked secret keeps the stored one.
    saveIntegration("atlassian", {
      url: "https://a.atlassian.net", email: "a@a", api_token: SECRET_MASK,
      client_id: "synthetic-client-id", client_secret: SECRET_MASK,
    });
    expect(getIntegrationRaw("atlassian")?.client_secret).toBe("synthetic-client-secret");
  });

  it("does not require the Atlassian OAuth app fields for API-token setups", () => {
    const r = saveIntegration("atlassian", { url: "https://a.atlassian.net", email: "a@a", api_token: "ATATT-secret" });
    expect("error" in r ? r.error : null).toBeNull();
  });

  it("stores an API-token-only Atlassian save as api_key, not oauth", () => {
    const r = saveIntegration("atlassian", { url: "https://a.atlassian.net", email: "a@a", api_token: "ATATT-secret" });
    expect("error" in r ? r.error : null).toBeNull();
    const rows = listCredentials({ type: "integration", provider: "atlassian" });
    expect(rows).toHaveLength(1);
    expect(rows[0].auth_method).toBe("api_key");
  });

  it("preserves the Atlassian OAuth refresh token and app credentials when the card re-saves masked secrets", () => {
    createCredential({
      id: "integration-atlassian", type: "integration", provider: "atlassian", auth_method: "oauth",
      params: {
        url: "https://a.atlassian.net", email: "a@a", api_token: "ATATT-secret",
        client_id: "synthetic-client-id", client_secret: "synthetic-client-secret", refresh_token: "synthetic-refresh-token",
      },
    });
    const r = saveIntegration("atlassian", {
      url: "https://a.atlassian.net", email: "a@a", api_token: SECRET_MASK,
      client_id: "synthetic-client-id", client_secret: SECRET_MASK, refresh_token: SECRET_MASK,
    });
    expect("error" in r ? r.error : null).toBeNull();
    const raw = getIntegrationRaw("atlassian");
    expect(raw?.refresh_token).toBe("synthetic-refresh-token");
    expect(raw?.client_id).toBe("synthetic-client-id");
    expect(raw?.client_secret).toBe("synthetic-client-secret");
    expect(listCredentials({ type: "integration", provider: "atlassian" })[0].auth_method).toBe("oauth");
  });

  it("preserves the Atlassian refresh token when the card omits it entirely", () => {
    createCredential({
      id: "integration-atlassian", type: "integration", provider: "atlassian", auth_method: "oauth",
      params: {
        url: "https://a.atlassian.net", email: "a@a", api_token: "ATATT-secret",
        client_id: "synthetic-client-id", client_secret: "synthetic-client-secret", refresh_token: "synthetic-refresh-token",
      },
    });
    saveIntegration("atlassian", { url: "https://a.atlassian.net", email: "a@a", api_token: SECRET_MASK });
    expect(getIntegrationRaw("atlassian")?.refresh_token).toBe("synthetic-refresh-token");
    expect(listCredentials({ type: "integration", provider: "atlassian" })[0].auth_method).toBe("oauth");
  });

  it("masks the Atlassian refresh token in the status values", () => {
    saveIntegration("atlassian", {
      url: "https://a.atlassian.net", email: "a@a", api_token: "ATATT-secret",
      client_id: "synthetic-client-id", client_secret: "synthetic-client-secret", refresh_token: "synthetic-refresh-token",
    });
    expect(getIntegrationStatus("atlassian")?.values.refresh_token).toBe(SECRET_MASK);
  });

  it("keeps Gmail and Outlook saves derived as oauth", () => {
    // Outlook requires all three fields, so save the full set for both.
    const gmail = saveIntegration("gmail", { client_id: "synthetic-gmail-client", client_secret: "synthetic-gmail-secret", refresh_token: "synthetic-gmail-refresh" });
    const outlook = saveIntegration("outlook", { client_id: "synthetic-outlook-client", client_secret: "synthetic-outlook-secret", refresh_token: "synthetic-outlook-refresh" });
    expect("error" in gmail ? gmail.error : null).toBeNull();
    expect("error" in outlook ? outlook.error : null).toBeNull();
    expect(listCredentials({ type: "integration", provider: "gmail" })[0].auth_method).toBe("oauth");
    expect(listCredentials({ type: "integration", provider: "outlook" })[0].auth_method).toBe("oauth");
  });

  it("keeps DeepSeek web credentials separate from the chat-model integration", () => {
    saveIntegration("deepseek-web", { api_key: "separate-test-value" });
    expect(getIntegrationRaw("deepseek-web")?.api_key).toBe("separate-test-value");
    expect(getIntegrationRaw("deepseek")).toBeNull();
    expect(getIntegrationStatus("deepseek-web")?.values.api_key).toBe(SECRET_MASK);
    expect(listIntegrations().find((s) => s.name === "deepseek-web")?.configured).toBe(true);
  });

  it("preserves existing secret when the UI re-saves with SECRET_MASK", () => {
    saveIntegration("anthropic", { api_key: "sk-ant-ORIGINAL" });
    // Simulate the UI round-trip: client received SECRET_MASK, didn't
    // edit it, sent it back. The server must keep ORIGINAL, not blank it.
    saveIntegration("anthropic", { api_key: SECRET_MASK });
    expect(getIntegrationRaw("anthropic")?.api_key).toBe("sk-ant-ORIGINAL");
  });

  it("adds an iCloud SMTP address without replacing a masked existing app password", () => {
    saveIntegration("icloud", { apple_id: "apple-account@example.com", app_password: "synthetic-app-password" });
    expect(getIntegrationStatus("icloud")?.values.app_password).toBe(SECRET_MASK);
    saveIntegration("icloud", {
      apple_id: "apple-account@example.com", app_password: SECRET_MASK, mail_address: "synthetic@icloud.com",
    });
    expect(getIntegrationRaw("icloud")).toEqual({
      apple_id: "apple-account@example.com", app_password: "synthetic-app-password", mail_address: "synthetic@icloud.com",
    });
  });

  it("updates fields in place — no duplicate credential rows on re-save", () => {
    saveIntegration("github", { token: "ghp_v1" });
    saveIntegration("github", { token: "ghp_v2" });
    const rows = listCredentials({ type: "integration", provider: "github" });
    expect(rows.length).toBe(1);
    expect(getIntegrationRaw("github")?.token).toBe("ghp_v2");
  });

  it("listIntegrations enumerates every known integration with correct configured flag", () => {
    saveIntegration("anthropic", { api_key: "sk-ant-listed" });
    const all = listIntegrations();
    // Spot a few well-known names.
    expect(all.find((s) => s.name === "anthropic")?.configured).toBe(true);
    expect(all.find((s) => s.name === "atlassian")?.configured).toBe(false);
    expect(all.find((s) => s.name === "gmail")?.configured).toBe(false);
  });

  it("deleteIntegration removes the credential and only the targeted provider", () => {
    saveIntegration("anthropic", { api_key: "sk-keep" });
    saveIntegration("github", { token: "ghp-drop" });
    expect(deleteIntegration("github")).toBe(true);
    expect(getIntegrationRaw("github")).toBeNull();
    // Untouched providers stay.
    expect(getIntegrationRaw("anthropic")?.api_key).toBe("sk-keep");
  });

  it("deleteIntegration purges every credential row for that provider (multi-instance future)", () => {
    // Pre-stage two credentials for the same integration name as a user
    // would if the panel grew multi-instance support.
    createCredential({ id: "integration-github", type: "integration", provider: "github", auth_method: "api_key", params: { token: "ghp_one" } });
    createCredential({ id: "integration-github-2", type: "integration", provider: "github", auth_method: "api_key", params: { token: "ghp_two" } });
    expect(listCredentials({ type: "integration", provider: "github" }).length).toBe(2);

    expect(deleteIntegration("github")).toBe(true);
    expect(listCredentials({ type: "integration", provider: "github" }).length).toBe(0);
  });

  it("does not touch credentials of other types", () => {
    createCredential({ type: "model", provider: "anthropic", params: { api_key: "sk-model-isolated" } });
    saveIntegration("anthropic", { api_key: "sk-int-anth" });
    deleteIntegration("anthropic");
    const modelCreds = listCredentials({ type: "model", provider: "anthropic" });
    expect(modelCreds.some((c) => c.id === "model-anthropic")).toBe(true);
  });

  it("first save after a legacy migration sweeps the plaintext memory_store row", () => {
    const db = getDb();
    // Simulate the state right after commit A: credential exists AND the
    // legacy plaintext row is still lingering (the migration leaves it
    // intentionally for back-compat during the same release). The very
    // next save must purge it so secrets aren't left in plaintext.
    const t = new Date().toISOString();
    db.prepare(
      "INSERT INTO memory_store (namespace, key, value, created_at, updated_at) VALUES ('integrations', 'github', ?, ?, ?)",
    ).run(JSON.stringify({ token: "ghp_legacy_plaintext" }), t, t);

    saveIntegration("github", { token: "ghp_new" });

    const stillThere = db.prepare(
      "SELECT 1 FROM memory_store WHERE namespace='integrations' AND key='github'",
    ).get();
    expect(stillThere).toBeUndefined();
    expect(getIntegrationRaw("github")?.token).toBe("ghp_new");
  });

  it("rejects unknown integration names from save and delete", () => {
    const r = saveIntegration("not-a-real-integration", { api_key: "x" });
    expect("error" in r).toBe(true);
    expect(deleteIntegration("also-fake")).toBe(false);
  });

  it("rejects an empty required field instead of silently writing it", () => {
    const r = saveIntegration("anthropic", { api_key: "   " });
    expect("error" in r).toBe(true);
    // And no credential was created as a side effect of the failed write.
    expect(listCredentials({ type: "integration", provider: "anthropic" }).length).toBe(0);
  });

  it("does not create a configured row from an empty optional credential field", () => {
    const result = saveIntegration("github-copilot", { api_key: "" });
    expect("error" in result).toBe(true);
    expect(getIntegrationStatus("github-copilot")?.configured).toBe(false);
    expect(listCredentials({ type: "integration", provider: "github-copilot" })).toHaveLength(0);
  });
});

describe("integrations store: auth modes (ADR-0139)", () => {
  beforeEach(() => wipeAll());

  const SITE = "https://a.atlassian.net";
  const apiKeyBody = { url: SITE, email: "a@a", api_token: "ATATT-synthetic" };
  const oauthApp = { client_id: "synthetic-client-id", client_secret: "synthetic-client-secret" };
  const err = (r: unknown): string | null => (r && typeof r === "object" && "error" in r ? String((r as { error: string }).error) : null);
  const authMethodOf = (name: string): string | undefined =>
    listCredentials({ type: "integration", provider: name })[0]?.auth_method;
  const seedAtlassian = (auth_method: "api_key" | "oauth", params: Record<string, string>): void => {
    createCredential({ id: "integration-atlassian", type: "integration", provider: "atlassian", auth_method, params });
  };

  it("A: Atlassian declares exactly the api_key and oauth modes, over declared fields only", () => {
    const modes = (INTEGRATIONS.atlassian as { auth_modes?: Array<{ id: string; label: string; fields: string[]; required: string[] }> }).auth_modes;
    expect(modes?.map((m) => m.id)).toEqual(["api_key", "oauth"]);
    expect(modes?.[0]).toEqual({
      id: "api_key", label: "API token",
      fields: ["url", "email", "api_token", "cloud_id"], required: ["url", "email", "api_token"],
    });
    expect(modes?.[1]).toEqual({
      id: "oauth", label: "OAuth (Connect Atlassian)",
      fields: ["client_id", "client_secret", "refresh_token", "url", "cloud_id"], required: ["client_id", "client_secret"],
    });
    const declared = new Set(INTEGRATIONS.atlassian.fields.map((f) => f.key));
    for (const m of modes ?? []) {
      for (const k of [...m.fields, ...m.required]) expect(declared.has(k)).toBe(true);
      for (const k of m.required) expect(m.fields).toContain(k);
    }
    const modal = Object.entries(INTEGRATIONS).filter(([, d]) => "auth_modes" in d).map(([n]) => n);
    expect(modal).toEqual(["atlassian"]);
  });

  it("B: api_key mode requires url, email and api_token, and not the OAuth app", () => {
    for (const missing of ["url", "email", "api_token"] as const) {
      const body: Record<string, string> = { ...apiKeyBody };
      delete body[missing];
      const r = saveIntegration("atlassian", body, "api_key");
      expect(err(r)).toContain(`"${missing}"`);
    }
    expect(listCredentials({ type: "integration", provider: "atlassian" })).toHaveLength(0);
    const ok = saveIntegration("atlassian", apiKeyBody, "api_key");
    expect(err(ok)).toBeNull();
    expect(authMethodOf("atlassian")).toBe("api_key");
    expect(getIntegrationRaw("atlassian")?.client_id).toBeUndefined();
  });

  it("C: oauth mode needs only the OAuth app, and rejects a missing client secret", () => {
    const ok = saveIntegration("atlassian", { ...oauthApp }, "oauth");
    expect(err(ok)).toBeNull();
    expect(authMethodOf("atlassian")).toBe("oauth");
    expect(getIntegrationRaw("atlassian")).toEqual(oauthApp);
    wipeAll();
    const bad = saveIntegration("atlassian", { client_id: "synthetic-client-id" }, "oauth");
    expect(err(bad)).toContain("client_secret");
    expect(listCredentials({ type: "integration", provider: "atlassian" })).toHaveLength(0);
  });

  it("C: oauth mode also accepts a connected row re-saved with url/cloud_id and masked secrets", () => {
    seedAtlassian("oauth", { ...oauthApp, refresh_token: "synthetic-refresh", url: SITE, cloud_id: "synthetic-cloud" });
    const r = saveIntegration("atlassian", { client_id: oauthApp.client_id, client_secret: SECRET_MASK, refresh_token: SECRET_MASK, url: "https://b.atlassian.net" }, "oauth");
    expect(err(r)).toBeNull();
    const raw = getIntegrationRaw("atlassian");
    expect(raw?.url).toBe("https://b.atlassian.net");
    expect(raw?.cloud_id).toBe("synthetic-cloud");
    expect(raw?.refresh_token).toBe("synthetic-refresh");
  });

  it("D: an oauth-mode save keeps a previously saved api_token and email", () => {
    seedAtlassian("api_key", { ...apiKeyBody });
    for (const body of [
      { ...oauthApp },
      { ...oauthApp, email: "", api_token: "" },
      { ...oauthApp, api_token: SECRET_MASK },
    ]) {
      expect(err(saveIntegration("atlassian", body, "oauth"))).toBeNull();
      const raw = getIntegrationRaw("atlassian");
      expect(raw?.api_token).toBe("ATATT-synthetic");
      expect(raw?.email).toBe("a@a");
      expect(raw?.client_id).toBe(oauthApp.client_id);
      expect(authMethodOf("atlassian")).toBe("oauth");
    }
  });

  it("D: an api_key-mode save keeps a previously saved refresh_token, client_id and client_secret", () => {
    seedAtlassian("oauth", { ...oauthApp, refresh_token: "synthetic-refresh" });
    for (const body of [
      { ...apiKeyBody },
      { ...apiKeyBody, client_id: "", client_secret: SECRET_MASK, refresh_token: SECRET_MASK },
    ]) {
      expect(err(saveIntegration("atlassian", body, "api_key"))).toBeNull();
      const raw = getIntegrationRaw("atlassian");
      expect(raw?.refresh_token).toBe("synthetic-refresh");
      expect(raw?.client_id).toBe(oauthApp.client_id);
      expect(raw?.client_secret).toBe(oauthApp.client_secret);
      expect(raw?.api_token).toBe("ATATT-synthetic");
      expect(authMethodOf("atlassian")).toBe("api_key");
    }
  });

  it("E: an undeclared auth method returns an error and writes nothing", () => {
    const bogus = "bogus" as unknown as "oauth";
    const r = saveIntegration("atlassian", apiKeyBody, bogus);
    expect(err(r)).toBe('unknown auth method "bogus" for "atlassian"');
    expect(listCredentials({ type: "integration", provider: "atlassian" })).toHaveLength(0);
    seedAtlassian("api_key", { ...apiKeyBody });
    const r2 = saveIntegration("atlassian", { ...apiKeyBody, email: "changed@a" }, bogus);
    expect(err(r2)).toContain("unknown auth method");
    expect(getIntegrationRaw("atlassian")?.email).toBe("a@a");
    expect(authMethodOf("atlassian")).toBe("api_key");
  });

  it("F: with no authMethod an existing oauth credential selects oauth", () => {
    seedAtlassian("oauth", { ...oauthApp, refresh_token: "synthetic-refresh" });
    expect(err(saveIntegration("atlassian", { client_id: oauthApp.client_id, client_secret: SECRET_MASK }))).toBeNull();
    expect(authMethodOf("atlassian")).toBe("oauth");
  });

  it("F: an existing api_key credential wins over a saved refresh_token", () => {
    seedAtlassian("api_key", { ...apiKeyBody, refresh_token: "synthetic-refresh" });
    expect(err(saveIntegration("atlassian", { url: SITE, email: "a@a", api_token: SECRET_MASK }))).toBeNull();
    expect(authMethodOf("atlassian")).toBe("api_key");
    expect(getIntegrationRaw("atlassian")?.refresh_token).toBe("synthetic-refresh");
  });

  it("F: a first save without a refresh_token defaults to the first mode, api_key", () => {
    expect(err(saveIntegration("atlassian", apiKeyBody))).toBeNull();
    expect(authMethodOf("atlassian")).toBe("api_key");
    wipeAll();
    // OAuth-only fields do not satisfy the api_key requirements.
    expect(err(saveIntegration("atlassian", { ...oauthApp }))).toContain("\"url\"");
  });

  it("F: a first save that includes a refresh_token infers oauth", () => {
    expect(err(saveIntegration("atlassian", { ...oauthApp, refresh_token: "synthetic-refresh" }))).toBeNull();
    expect(authMethodOf("atlassian")).toBe("oauth");
  });

  it("F: a masked refresh_token does not by itself infer oauth", () => {
    expect(err(saveIntegration("atlassian", { ...apiKeyBody, refresh_token: SECRET_MASK }))).toBeNull();
    expect(authMethodOf("atlassian")).toBe("api_key");
  });

  it("F: an existing credential with an undeclared auth_method falls back to refresh_token inference", () => {
    createCredential({ id: "integration-atlassian", type: "integration", provider: "atlassian", auth_method: "bearer", params: { ...oauthApp, refresh_token: "synthetic-refresh" } });
    expect(err(saveIntegration("atlassian", { client_id: oauthApp.client_id, client_secret: SECRET_MASK }))).toBeNull();
    expect(authMethodOf("atlassian")).toBe("oauth");
  });

  it("G: Gmail and Outlook still store oauth and ignore a passed authMethod", () => {
    const gmail = saveIntegration("gmail", { client_id: "synthetic-gmail-client", client_secret: "synthetic-gmail-secret" }, "api_key");
    const outlook = saveIntegration("outlook", { client_id: "synthetic-outlook-client", client_secret: "synthetic-outlook-secret", refresh_token: "synthetic-outlook-refresh" }, "api_key");
    const bogus = saveIntegration("gmail", { client_id: "synthetic-gmail-client", client_secret: SECRET_MASK }, "bogus" as unknown as "oauth");
    expect(err(gmail)).toBeNull();
    expect(err(outlook)).toBeNull();
    expect(err(bogus)).toBeNull();
    expect(authMethodOf("gmail")).toBe("oauth");
    expect(authMethodOf("outlook")).toBe("oauth");
  });

  it("G: an integration without client_id/client_secret still stores api_key, whatever authMethod is passed", () => {
    expect(err(saveIntegration("anthropic", { api_key: "sk-ant-synthetic" }, "oauth"))).toBeNull();
    expect(authMethodOf("anthropic")).toBe("api_key");
    // The field's own required flag still applies without modes.
    expect(err(saveIntegration("jira_align", { url: "https://j.example" }, "oauth"))).toContain("api_token");
  });
});

describe("integrations store: Atlassian Cloud ID validation", () => {
  beforeEach(() => wipeAll());

  const SITE = "https://a.atlassian.net";
  const apiKeyBody = { url: SITE, email: "a@a", api_token: "ATATT-synthetic" };
  const oauthApp = { client_id: "synthetic-client-id", client_secret: "synthetic-client-secret" };
  // Looks like an OAuth client ID, not a UUID (the reported failure shape).
  const BAD = "VA6PEVKfHrZuzI6P6qyUlVQjh3a7ABzS";
  const GOOD = "1324a887-45db-1bf4-1e99-ef0ff456d421";
  const err = (r: unknown): string | null => (r && typeof r === "object" && "error" in r ? String((r as { error: string }).error) : null);
  const rows = () => listCredentials({ type: "integration", provider: "atlassian" });
  const metaRows = () =>
    getDb().prepare("SELECT COUNT(*) AS n FROM memory_store WHERE namespace='integrations'").get() as { n: number };

  const cases: Array<{ label: string; body: Record<string, string>; mode?: "api_key" | "oauth" }> = [
    { label: "api_key mode", body: { ...apiKeyBody, cloud_id: BAD }, mode: "api_key" },
    { label: "oauth mode", body: { ...oauthApp, cloud_id: BAD }, mode: "oauth" },
    { label: "no authMethod (api_key fields)", body: { ...apiKeyBody, cloud_id: BAD } },
    { label: "no authMethod (oauth fields)", body: { ...oauthApp, cloud_id: BAD } },
  ];

  for (const c of cases) {
    it(`rejects a non-UUID cloud_id before any write: ${c.label}`, () => {
      const r = saveIntegration("atlassian", c.body, c.mode);
      expect(err(r)).toBe(invalidCloudIdMessage(BAD));
      expect(rows()).toHaveLength(0);
      expect(getIntegrationRaw("atlassian")).toBeNull();
      expect(metaRows().n).toBe(0);
    });

    it(`leaves an existing row byte-for-byte unchanged on a bad cloud_id: ${c.label}`, () => {
      expect(err(saveIntegration("atlassian", { ...apiKeyBody, cloud_id: GOOD }, "api_key"))).toBeNull();
      const before = JSON.stringify(rows());
      const rawBefore = JSON.stringify(getIntegrationRaw("atlassian"));
      const metaBefore = JSON.stringify(getDb().prepare("SELECT * FROM memory_store ORDER BY namespace, key").all());
      const r = saveIntegration("atlassian", { ...c.body, email: "changed@a" }, c.mode);
      expect(err(r)).toBe(invalidCloudIdMessage(BAD));
      expect(JSON.stringify(rows())).toBe(before);
      expect(JSON.stringify(getIntegrationRaw("atlassian"))).toBe(rawBefore);
      expect(JSON.stringify(getDb().prepare("SELECT * FROM memory_store ORDER BY namespace, key").all())).toBe(metaBefore);
    });
  }

  it("rejects other non-UUID shapes (too short, trailing text, hyphenless UUID)", () => {
    for (const bad of ["synthetic-cloud", `${GOOD}-x`, GOOD.replaceAll("-", ""), "https://a.atlassian.net"]) {
      expect(err(saveIntegration("atlassian", { ...apiKeyBody, cloud_id: bad }, "api_key"))).toBe(invalidCloudIdMessage(bad));
    }
    expect(rows()).toHaveLength(0);
  });

  it("accepts a valid UUID in both modes and returns it in the status values", () => {
    const r = saveIntegration("atlassian", { ...apiKeyBody, cloud_id: GOOD }, "api_key");
    expect(err(r)).toBeNull();
    expect(getIntegrationStatus("atlassian")?.values.cloud_id).toBe(GOOD);
    expect(getIntegrationRaw("atlassian")?.cloud_id).toBe(GOOD);
    wipeAll();
    const o = saveIntegration("atlassian", { ...oauthApp, cloud_id: GOOD }, "oauth");
    expect(err(o)).toBeNull();
    expect(getIntegrationRaw("atlassian")?.cloud_id).toBe(GOOD);
    wipeAll();
    expect(err(saveIntegration("atlassian", { ...apiKeyBody, cloud_id: GOOD }))).toBeNull();
    expect(getIntegrationRaw("atlassian")?.cloud_id).toBe(GOOD);
  });

  it("accepts an uppercase UUID and stores it as given", () => {
    const upper = GOOD.toUpperCase();
    expect(err(saveIntegration("atlassian", { ...apiKeyBody, cloud_id: upper }, "api_key"))).toBeNull();
    expect(getIntegrationRaw("atlassian")?.cloud_id).toBe(upper);
  });

  it("accepts a UUID with surrounding whitespace and stores it as given (mergeField does not trim values)", () => {
    const padded = `  ${GOOD}\n`;
    expect(err(saveIntegration("atlassian", { ...apiKeyBody, cloud_id: padded }, "api_key"))).toBeNull();
    expect(getIntegrationRaw("atlassian")?.cloud_id).toBe(padded);
  });

  it("accepts a blank, whitespace-only or omitted cloud_id as before", () => {
    expect(err(saveIntegration("atlassian", { ...apiKeyBody }, "api_key"))).toBeNull();
    expect(getIntegrationRaw("atlassian")?.cloud_id).toBeUndefined();
    wipeAll();
    for (const blank of ["", "   ", "\t\n"]) {
      expect(err(saveIntegration("atlassian", { ...apiKeyBody, cloud_id: blank }, "api_key"))).toBeNull();
      expect(getIntegrationRaw("atlassian")?.cloud_id).toBeUndefined();
      wipeAll();
      expect(err(saveIntegration("atlassian", { ...oauthApp, cloud_id: blank }, "oauth"))).toBeNull();
      wipeAll();
    }
  });

  it("does not treat SECRET_MASK as a bad cloud_id (cloud_id is not a secret field)", () => {
    // The check skips the masked sentinel. cloud_id is declared secret:false, so
    // mergeField does not treat the mask as "keep existing" and stores it
    // literally; the save is accepted, not rejected by the format check.
    expect(err(saveIntegration("atlassian", { ...apiKeyBody, cloud_id: SECRET_MASK }, "api_key"))).toBeNull();
    expect(getIntegrationRaw("atlassian")?.cloud_id).toBe(SECRET_MASK);
  });

  it("does not affect other integrations", () => {
    expect(err(saveIntegration("gmail", { client_id: "synthetic-gmail-client", client_secret: "synthetic-gmail-secret" }))).toBeNull();
    expect(err(saveIntegration("jira_align", { url: "https://j.example", api_token: "synthetic-token" }))).toBeNull();
  });
});

describe("integrations store: status auth_method and outside-mode values (ADR-0139)", () => {
  beforeEach(() => wipeAll());

  const SITE = "https://a.atlassian.net";
  const oauthApp = { client_id: "synthetic-client-id", client_secret: "synthetic-client-secret" };
  const seedAtlassian = (auth_method: string, params: Record<string, string>): void => {
    createCredential({ id: "integration-atlassian", type: "integration", provider: "atlassian", auth_method: auth_method as "oauth", params });
  };
  const authMethodOf = (name: string): string | undefined =>
    listCredentials({ type: "integration", provider: name })[0]?.auth_method;

  it("S: an OAuth-only Atlassian row reports oauth with secrets masked and the rest plain", () => {
    seedAtlassian("oauth", { ...oauthApp, refresh_token: "synthetic-refresh", url: SITE, cloud_id: "synthetic-cloud" });
    const s = getIntegrationStatus("atlassian");
    expect(s?.configured).toBe(true);
    expect(s?.auth_method).toBe("oauth");
    expect(s?.values.client_secret).toBe(SECRET_MASK);
    expect(s?.values.refresh_token).toBe(SECRET_MASK);
    expect(s?.values.client_id).toBe(oauthApp.client_id);
    expect(s?.values.url).toBe(SITE);
    expect(s?.values.cloud_id).toBe("synthetic-cloud");
    expect(s?.values.email).toBeUndefined();
    expect(s?.values.api_token).toBeUndefined();
  });

  it("S: an api_key row that also holds a refresh_token reports api_key", () => {
    seedAtlassian("api_key", { url: SITE, email: "a@a", api_token: "ATATT-synthetic", refresh_token: "synthetic-refresh" });
    expect(getIntegrationStatus("atlassian")?.auth_method).toBe("api_key");
  });

  it("S: with no row the status omits the auth_method key, in both getIntegrationStatus and listIntegrations", () => {
    const s = getIntegrationStatus("atlassian");
    expect(s?.configured).toBe(false);
    expect(s).not.toHaveProperty("auth_method");
    for (const entry of listIntegrations()) {
      expect(entry.configured).toBe(false);
      expect(entry).not.toHaveProperty("auth_method");
    }
  });

  it("S: listIntegrations carries auth_method for configured integrations and omits it otherwise", () => {
    seedAtlassian("api_key", { url: SITE, email: "a@a", api_token: "ATATT-synthetic" });
    saveIntegration("anthropic", { api_key: "sk-ant-synthetic" });
    const byName = new Map(listIntegrations().map((e) => [e.name, e]));
    expect(byName.get("atlassian")?.auth_method).toBe("api_key");
    expect(byName.get("anthropic")?.auth_method).toBe("api_key");
    expect(byName.get("gmail")).not.toHaveProperty("auth_method");
  });

  it("S: a stored value other than api_key or oauth omits the key", () => {
    seedAtlassian("bearer", { url: SITE, email: "a@a", api_token: "ATATT-synthetic" });
    expect(getIntegrationStatus("atlassian")).not.toHaveProperty("auth_method");
    expect(listIntegrations().find((e) => e.name === "atlassian")).not.toHaveProperty("auth_method");
  });

  it("S: the status returned by saveIntegration carries the saved mode", () => {
    const r = saveIntegration("atlassian", { ...oauthApp }, "oauth");
    expect("error" in r ? null : r.auth_method).toBe("oauth");
  });

  it("S: Gmail and Outlook statuses carry oauth once saved", () => {
    saveIntegration("gmail", { client_id: "synthetic-gmail-client", client_secret: "synthetic-gmail-secret" });
    saveIntegration("outlook", { client_id: "synthetic-outlook-client", client_secret: "synthetic-outlook-secret", refresh_token: "synthetic-outlook-refresh" });
    expect(getIntegrationStatus("gmail")?.auth_method).toBe("oauth");
    expect(getIntegrationStatus("outlook")?.auth_method).toBe("oauth");
    const byName = new Map(listIntegrations().map((e) => [e.name, e]));
    expect(byName.get("gmail")?.auth_method).toBe("oauth");
    expect(byName.get("outlook")?.auth_method).toBe("oauth");
  });

  it("O: a non-blank value outside the oauth mode is stored and the mode stays oauth", () => {
    const r = saveIntegration("atlassian", { ...oauthApp, email: "a@b.test", api_token: "tok" }, "oauth");
    expect("error" in r).toBe(false);
    const raw = getIntegrationRaw("atlassian");
    expect(raw?.email).toBe("a@b.test");
    expect(raw?.api_token).toBe("tok");
    expect(authMethodOf("atlassian")).toBe("oauth");
  });

  it("O: a non-blank value outside the api_key mode is stored and the mode stays api_key", () => {
    const r = saveIntegration(
      "atlassian",
      { url: SITE, email: "a@a", api_token: "ATATT-synthetic", client_id: "synthetic-client-id" },
      "api_key",
    );
    expect("error" in r).toBe(false);
    expect(getIntegrationRaw("atlassian")?.client_id).toBe("synthetic-client-id");
    expect(authMethodOf("atlassian")).toBe("api_key");
  });

  it("L: a two-argument legacy call into an oauth row keeps the oauth label while storing API-token fields (known limitation, ADR-0139)", () => {
    seedAtlassian("oauth", { ...oauthApp, refresh_token: "synthetic-refresh" });
    const r = saveIntegration("atlassian", { client_id: oauthApp.client_id, client_secret: SECRET_MASK, url: SITE, email: "a@a", api_token: "ATATT-synthetic" });
    expect("error" in r).toBe(false);
    const raw = getIntegrationRaw("atlassian");
    expect(raw?.email).toBe("a@a");
    expect(raw?.api_token).toBe("ATATT-synthetic");
    // Documented limitation: the label is not re-derived from the saved fields.
    expect(authMethodOf("atlassian")).toBe("oauth");
    expect(getIntegrationStatus("atlassian")?.auth_method).toBe("oauth");
  });
});

describe("integrations store: multi-instance + ALS routing", () => {
  beforeEach(() => wipeAll());

  it("getIntegrationRaw resolves the default credential when no ALS frame is active", () => {
    // Two credentials for the same integration; promote the second as default.
    createCredential({ id: "integration-github", type: "integration", provider: "github", auth_method: "api_key", params: { token: "ghp_default_was_first" } });
    const second = createCredential({ id: "integration-github-work", type: "integration", provider: "github", auth_method: "api_key", params: { token: "ghp_now_default" } });
    setDefaultCredential(second.id);
    expect(getIntegrationRaw("github")?.token).toBe("ghp_now_default");
  });

  it("getIntegrationRawById loads a specific credential regardless of default flag", () => {
    createCredential({ id: "integration-github", type: "integration", provider: "github", auth_method: "api_key", params: { token: "ghp_default" } });
    createCredential({ id: "integration-github-personal", type: "integration", provider: "github", auth_method: "api_key", params: { token: "ghp_personal" } });
    expect(getIntegrationRawById("integration-github-personal")?.token).toBe("ghp_personal");
    expect(getIntegrationRawById("integration-github")?.token).toBe("ghp_default");
  });

  it("getIntegrationRawById returns null for unknown ids", () => {
    expect(getIntegrationRawById("does-not-exist")).toBeNull();
  });

  it("ALS frame with matching provider routes getIntegrationRaw to the override credential", () => {
    createCredential({ id: "integration-github", type: "integration", provider: "github", auth_method: "api_key", params: { token: "ghp_default" } });
    createCredential({ id: "integration-github-work", type: "integration", provider: "github", auth_method: "api_key", params: { token: "ghp_work" } });

    const out = runWithToolCredentialContext(
      { toolName: "github_create_issue", toolCredentials: { github_create_issue: "integration-github-work" } },
      () => getIntegrationRaw("github"),
    );
    expect(out?.token).toBe("ghp_work");
  });

  it("ALS override for a different tool name falls back to the default", () => {
    createCredential({ id: "integration-github", type: "integration", provider: "github", auth_method: "api_key", params: { token: "ghp_default" } });
    createCredential({ id: "integration-github-work", type: "integration", provider: "github", auth_method: "api_key", params: { token: "ghp_work" } });

    const out = runWithToolCredentialContext(
      // Override only applies to a different tool name — current resolver
      // sees no entry for "github_list_repos" and uses the default.
      { toolName: "github_list_repos", toolCredentials: { github_create_issue: "integration-github-work" } },
      () => getIntegrationRaw("github"),
    );
    expect(out?.token).toBe("ghp_default");
  });

  it("ALS override pointing at the WRONG provider is ignored (security)", () => {
    // gmail tool that mistakenly points at a github credential id must
    // NOT leak the github token through getIntegrationRaw("gmail").
    createCredential({ id: "integration-gmail", type: "integration", provider: "gmail", auth_method: "oauth", params: { client_id: "cid", client_secret: "sec", refresh_token: "rt" } });
    createCredential({ id: "integration-github", type: "integration", provider: "github", auth_method: "api_key", params: { token: "ghp_should_not_leak" } });

    const out = runWithToolCredentialContext(
      { toolName: "gmail_send", toolCredentials: { gmail_send: "integration-github" } },
      () => getIntegrationRaw("gmail"),
    );
    // Falls back to the gmail default credential, not the github one.
    expect(out?.client_id).toBe("cid");
    expect(out?.refresh_token).toBe("rt");
    // And definitely no github fields bled into the response.
    expect((out as Record<string, string>).token).toBeUndefined();
  });

  it("ALS override pointing at a stale/deleted id falls through to the default", () => {
    createCredential({ id: "integration-github", type: "integration", provider: "github", auth_method: "api_key", params: { token: "ghp_default" } });

    const out = runWithToolCredentialContext(
      { toolName: "github_create_issue", toolCredentials: { github_create_issue: "integration-github-deleted" } },
      () => getIntegrationRaw("github"),
    );
    expect(out?.token).toBe("ghp_default");
  });
});

// ---------------------------------------------------------------------------
// Credential health — configured ≠ verified (issue #1095)
// ---------------------------------------------------------------------------

describe("integrations store: credential health in status", () => {
  beforeEach(() => wipeAll());

  it("reports an invalid credential and the vendor error after an auth failure", () => {
    saveIntegration("github", { token: "ghp_synthetic_health" });
    recordCredentialFailure("github", { source: "tool", statusCode: 401, message: "Bad credentials" });
    const status = getIntegrationStatus("github")!;
    expect(status.configured).toBe(true);
    expect(status.credential_status).toBe("invalid");
    expect(status.credential_error).toBe("Bad credentials");
    expect(status.credential_checked_at).toEqual(expect.any(String));
  });

  it("reports unverified when a credential exists but was never observed", () => {
    saveIntegration("github", { token: "ghp_synthetic_health" });
    const status = getIntegrationStatus("github")!;
    expect(status.credential_status).toBe("unverified");
    expect(status.credential_checked_at).toBeNull();
    expect(status).not.toHaveProperty("credential_error");
  });

  it("reports verified and drops the error once the credential works again", () => {
    saveIntegration("github", { token: "ghp_synthetic_health" });
    recordCredentialFailure("github", { source: "tool", statusCode: 401, message: "Bad credentials" });
    recordCredentialSuccess("github", "tool");
    const status = getIntegrationStatus("github")!;
    expect(status.credential_status).toBe("verified");
    expect(status.credential_checked_at).toEqual(expect.any(String));
    expect(status).not.toHaveProperty("credential_error");
  });

  it("omits credential fields for unconfigured integrations", () => {
    const status = getIntegrationStatus("github")!;
    expect(status.configured).toBe(false);
    expect(status).not.toHaveProperty("credential_status");
    expect(status).not.toHaveProperty("credential_checked_at");
    expect(status).not.toHaveProperty("credential_error");
    for (const entry of listIntegrations().filter((e) => !e.configured)) {
      expect(entry).not.toHaveProperty("credential_status");
      expect(entry).not.toHaveProperty("credential_checked_at");
    }
  });

  it("listIntegrations carries credential health for configured entries", () => {
    saveIntegration("github", { token: "ghp_synthetic_health" });
    recordCredentialFailure("github", { source: "tool", statusCode: 401, message: "Bad credentials" });
    const entry = listIntegrations().find((e) => e.name === "github")!;
    expect(entry.configured).toBe(true);
    expect(entry.credential_status).toBe("invalid");
    expect(entry.credential_error).toBe("Bad credentials");
  });

  it("resets to unverified when the credential is re-saved", () => {
    saveIntegration("github", { token: "ghp_synthetic_health" });
    recordCredentialFailure("github", { source: "tool", statusCode: 401, message: "Bad credentials" });
    expect(getIntegrationStatus("github")!.credential_status).toBe("invalid");

    saveIntegration("github", { token: "ghp_synthetic_health_replaced" });

    const status = getIntegrationStatus("github")!;
    expect(status.credential_status).toBe("unverified");
    expect(status).not.toHaveProperty("credential_error");
  });

  it("does not carry a rejection across delete and re-add", () => {
    saveIntegration("github", { token: "ghp_synthetic_health" });
    recordCredentialFailure("github", { source: "tool", statusCode: 401, message: "Bad credentials" });

    deleteIntegration("github");
    saveIntegration("github", { token: "ghp_synthetic_health_replaced" });

    expect(getIntegrationStatus("github")!.credential_status).toBe("unverified");
  });
});

// ---------------------------------------------------------------------------
// Dynamic integrations — external drop-in provider registrations
// ---------------------------------------------------------------------------

const DROPIN_DEF = {
  label: "My LLM",
  category: "llm" as const,
  description: "A drop-in LLM provider.",
  fields: [
    { key: "api_key", label: "API Key", placeholder: "sk-...", secret: true, required: true },
    { key: "base_url", label: "Base URL", secret: false, required: false },
  ],
};

describe("dynamic integrations (drop-in providers)", () => {
  beforeEach(() => {
    clearDynamicIntegrations();
    // Clean up any credentials written by these tests
    const db = getDb();
    db.prepare("DELETE FROM credentials WHERE provider='my-llm' AND type='integration'").run();
  });

  it("isKnownIntegration does not recognise dynamic entries", () => {
    registerDynamicIntegration("my-llm", DROPIN_DEF);
    expect(isKnownIntegration("my-llm")).toBe(false);
  });

  it("isAnyKnownIntegration recognises both static and dynamic entries", () => {
    registerDynamicIntegration("my-llm", DROPIN_DEF);
    expect(isAnyKnownIntegration("anthropic")).toBe(true); // static
    expect(isAnyKnownIntegration("my-llm")).toBe(true);    // dynamic
    expect(isAnyKnownIntegration("unknown-xyz")).toBe(false);
  });

  it("clearDynamicIntegrations removes all dynamic entries", () => {
    registerDynamicIntegration("my-llm", DROPIN_DEF);
    clearDynamicIntegrations();
    expect(isAnyKnownIntegration("my-llm")).toBe(false);
  });

  it("listIntegrations includes dynamic entries alongside static ones", () => {
    registerDynamicIntegration("my-llm", DROPIN_DEF);
    const all = listIntegrations();
    const names = all.map((s) => s.name);
    expect(names).toContain("anthropic"); // static
    expect(names).toContain("my-llm");    // dynamic
  });

  it("getIntegrationStatus returns unconfigured status for a registered dynamic entry", () => {
    registerDynamicIntegration("my-llm", DROPIN_DEF);
    const status = getIntegrationStatus("my-llm");
    expect(status).not.toBeNull();
    expect(status!.configured).toBe(false);
    expect(status!.values).toEqual({});
  });

  it("getIntegrationStatus returns null for an unregistered name", () => {
    expect(getIntegrationStatus("never-registered")).toBeNull();
  });

  it("saveIntegration persists credentials for a dynamic entry", () => {
    registerDynamicIntegration("my-llm", DROPIN_DEF);
    const result = saveIntegration("my-llm", { api_key: "sk-test" });
    expect("error" in result).toBe(false);
    expect(getIntegrationRaw("my-llm")?.api_key).toBe("sk-test");
  });

  it("saveIntegration masks the secret field in the returned status", () => {
    registerDynamicIntegration("my-llm", DROPIN_DEF);
    const result = saveIntegration("my-llm", { api_key: "sk-test" });
    expect("error" in result).toBe(false);
    expect((result as { values: Record<string, string> }).values.api_key).toBe(SECRET_MASK);
  });

  it("saveIntegration returns an error for unknown (unregistered) provider", () => {
    const r = saveIntegration("never-registered", { api_key: "sk-test" });
    expect("error" in r).toBe(true);
  });

  it("deleteIntegration removes credentials for a dynamic entry", () => {
    registerDynamicIntegration("my-llm", DROPIN_DEF);
    saveIntegration("my-llm", { api_key: "sk-delete-me" });
    expect(deleteIntegration("my-llm")).toBe(true);
    expect(getIntegrationRaw("my-llm")).toBeNull();
  });

  it("deleteIntegration returns false for an unregistered name", () => {
    expect(deleteIntegration("never-registered")).toBe(false);
  });

  it("SECRET_MASK on re-save preserves the existing secret for dynamic entries", () => {
    registerDynamicIntegration("my-llm", DROPIN_DEF);
    saveIntegration("my-llm", { api_key: "sk-original" });
    saveIntegration("my-llm", { api_key: SECRET_MASK });
    expect(getIntegrationRaw("my-llm")?.api_key).toBe("sk-original");
  });

  it("non-secret fields are returned unmasked", () => {
    registerDynamicIntegration("my-llm", DROPIN_DEF);
    saveIntegration("my-llm", { api_key: "sk-test", base_url: "https://my-llm.internal" });
    const status = getIntegrationStatus("my-llm")!;
    expect(status.values.base_url).toBe("https://my-llm.internal");
    expect(status.values.api_key).toBe(SECRET_MASK);
  });

  it("listIntegrations shows configured=true for a dynamic entry with saved credentials", () => {
    registerDynamicIntegration("my-llm", DROPIN_DEF);
    saveIntegration("my-llm", { api_key: "sk-test" });
    const entry = listIntegrations().find((s) => s.name === "my-llm");
    expect(entry?.configured).toBe(true);
  });

  it("dynamic registration is per-name — multiple providers are independent", () => {
    registerDynamicIntegration("provider-a", { ...DROPIN_DEF, label: "A" });
    registerDynamicIntegration("provider-b", { ...DROPIN_DEF, label: "B" });
    expect(isAnyKnownIntegration("provider-a")).toBe(true);
    expect(isAnyKnownIntegration("provider-b")).toBe(true);
  });
});

describe("integrations store: multi-step writes are atomic", () => {
  beforeEach(() => wipeAll());

  function insertLegacyRow(name: string, token: string): void {
    const t = new Date().toISOString();
    getDb().prepare(
      "INSERT INTO memory_store (namespace, key, value, created_at, updated_at) VALUES ('integrations', ?, ?, ?, ?)",
    ).run(name, JSON.stringify({ token }), t, t);
  }

  function legacyRowExists(name: string): boolean {
    return getDb().prepare("SELECT 1 FROM memory_store WHERE namespace='integrations' AND key=?").get(name) !== undefined;
  }

  it("rolls back the credential update and legacy sweep when a later save step fails", () => {
    saveIntegration("github", { token: "ghp_old_synthetic" });
    insertLegacyRow("github", "ghp_legacy_synthetic");
    recordCredentialFailure("github", { source: "tool", statusCode: 401, message: "Bad credentials" });
    const db = getDb();
    // The field-source bookkeeping write is the last step; make it fail.
    db.exec(
      `CREATE TRIGGER fail_meta_write BEFORE INSERT ON memory_store
       WHEN NEW.namespace='integration_meta'
       BEGIN SELECT RAISE(ABORT, 'meta write failed'); END`,
    );
    try {
      expect(() => saveIntegration("github", { token: "ghp_new_synthetic" })).toThrow(/meta write failed/);
    } finally {
      db.exec("DROP TRIGGER fail_meta_write");
    }
    expect(getIntegrationRaw("github")?.token).toBe("ghp_old_synthetic");
    expect(legacyRowExists("github")).toBe(true);
    expect(getIntegrationStatus("github")?.credential_status).toBe("invalid");
  });

  it("rolls back the credential delete when removing the health record fails", () => {
    saveIntegration("github", { token: "ghp_old_synthetic" });
    insertLegacyRow("github", "ghp_legacy_synthetic");
    recordCredentialFailure("github", { source: "tool", statusCode: 401, message: "Bad credentials" });
    const db = getDb();
    db.exec(
      `CREATE TRIGGER fail_health_delete BEFORE DELETE ON memory_store
       WHEN OLD.namespace='integration_health'
       BEGIN SELECT RAISE(ABORT, 'health delete failed'); END`,
    );
    try {
      expect(() => deleteIntegration("github")).toThrow(/health delete failed/);
    } finally {
      db.exec("DROP TRIGGER fail_health_delete");
    }
    expect(getIntegrationRaw("github")?.token).toBe("ghp_old_synthetic");
    expect(legacyRowExists("github")).toBe(true);
    expect(listCredentials({ type: "integration", provider: "github" })).toHaveLength(1);
  });
});
