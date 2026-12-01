import { describe, it, expect, beforeEach, vi } from "vitest";
import { NextRequest } from "next/server";
import { GET, PUT } from "./route";
import { deleteCredential, listCredentials } from "@/lib/stores/credentials";

// tests/setup-data-dir.ts gives every test file its own JARELA_DB_DIR before
// this file's imports run, so static imports are safe here.

// Spies wrap the real implementations so every test still exercises the real
// store; they only let the ordering tests observe whether a call happened.
const spies = vi.hoisted(() => ({
  refresh: vi.fn(),
  save: vi.fn(),
}));

vi.mock("@/lib/providers/provider-integrations", async (importActual) => {
  const actual = await importActual<typeof import("@/lib/providers/provider-integrations")>();
  spies.refresh.mockImplementation(actual.refreshExternalProviderIntegrations);
  return { ...actual, refreshExternalProviderIntegrations: spies.refresh };
});

vi.mock("@/lib/stores/integrations", async (importActual) => {
  const actual = await importActual<typeof import("@/lib/stores/integrations")>();
  spies.save.mockImplementation(actual.saveIntegration);
  return { ...actual, saveIntegration: spies.save };
});

function put(name: string, body: Record<string, string>, query = ""): Promise<Response> {
  const req = new NextRequest(`http://localhost/api/v1/integrations/${name}${query}`, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return PUT(req, { params: Promise.resolve({ name }) });
}

function rows(provider: string) {
  return listCredentials({ type: "integration", provider });
}

const OAUTH_APP = { client_id: "synthetic-client-id", client_secret: "synthetic-client-secret" };
const API_TOKEN = { url: "https://example.atlassian.net", email: "user@example.com", api_token: "synthetic-token" };

beforeEach(() => {
  spies.refresh.mockClear();
  spies.save.mockClear();
  for (const row of listCredentials({ type: "integration" })) deleteCredential(row.id);
});

describe("PUT /api/v1/integrations/{name} auth_method query", () => {
  it("saves atlassian in oauth mode with only client_id and client_secret", async () => {
    const res = await put("atlassian", OAUTH_APP, "?auth_method=oauth");
    expect(res.status).toBe(200);
    const status = (await res.json()) as { values: Record<string, string> };
    expect(status.values).toHaveProperty("client_id");
    const stored = rows("atlassian");
    expect(stored).toHaveLength(1);
    expect(stored[0].auth_method).toBe("oauth");
  });

  it("rejects api_key mode without the API-token fields and writes nothing", async () => {
    const res = await put("atlassian", OAUTH_APP, "?auth_method=api_key");
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: string };
    expect(body.error).toMatch(/url|email|api_token/);
    expect(rows("atlassian")).toHaveLength(0);
  });

  it.each(["atlassian", "gmail"])("rejects an unknown auth_method for %s before the store and writes nothing", async (name) => {
    const body = name === "atlassian" ? API_TOKEN : { ...OAUTH_APP, refresh_token: "synthetic-refresh" };
    const res = await put(name, body, "?auth_method=bogus");
    expect(res.status).toBe(400);
    expect(await res.json()).toHaveProperty("error");
    expect(rows(name)).toHaveLength(0);
  });

  it("saves atlassian as api_key when no auth_method is given and the API-token fields are present", async () => {
    const res = await put("atlassian", API_TOKEN);
    expect(res.status).toBe(200);
    const stored = rows("atlassian");
    expect(stored).toHaveLength(1);
    expect(stored[0].auth_method).toBe("api_key");
  });

  it("ignores auth_method for an integration that declares no modes", async () => {
    const res = await put(
      "gmail",
      { ...OAUTH_APP, refresh_token: "synthetic-refresh" },
      "?auth_method=api_key",
    );
    expect(res.status).toBe(200);
    const stored = rows("gmail");
    expect(stored).toHaveLength(1);
    expect(stored[0].auth_method).toBe("oauth");
  });
});

describe("PUT /api/v1/integrations/{name} auth_method ordering", () => {
  // The body is deliberately malformed: if the route read it before checking
  // the query, the response would be the shared body validator's error.
  function putRaw(name: string, rawBody: string, query: string): { req: NextRequest; res: Promise<Response> } {
    const req = new NextRequest(`http://localhost/api/v1/integrations/${name}${query}`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: rawBody,
    });
    return { req, res: PUT(req, { params: Promise.resolve({ name }) }) };
  }

  it("returns 400 for an invalid auth_method before the provider refresh, the body read and any store write", async () => {
    const { req, res } = putRaw("atlassian", "{not json", "?auth_method=bogus");
    const response = await res;
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: "auth_method must be one of: api_key, oauth" });
    expect(spies.refresh).not.toHaveBeenCalled();
    expect(spies.save).not.toHaveBeenCalled();
    expect(req.bodyUsed).toBe(false);
    expect(rows("atlassian")).toHaveLength(0);
  });

  it("returns the auth_method error, not a body error, when both are invalid", async () => {
    const { res } = putRaw("atlassian", "[1,2", "?auth_method=bogus");
    const response = await res;
    expect(response.status).toBe(400);
    expect(((await response.json()) as { error: string }).error).toMatch(/^auth_method must be one of/);
  });

  it("returns 400 for an empty auth_method and writes nothing", async () => {
    const res = await put("atlassian", OAUTH_APP, "?auth_method=");
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "auth_method must be one of: api_key, oauth" });
    expect(spies.save).not.toHaveBeenCalled();
    expect(rows("atlassian")).toHaveLength(0);
  });

  it("uses the first value of a repeated auth_method when it is valid", async () => {
    const res = await put("atlassian", OAUTH_APP, "?auth_method=oauth&auth_method=bogus");
    expect(res.status).toBe(200);
    expect(spies.refresh).toHaveBeenCalled();
    expect(spies.save).toHaveBeenCalledWith("atlassian", OAUTH_APP, "oauth");
    expect(rows("atlassian")[0].auth_method).toBe("oauth");
  });

  it("returns 400 when the first value of a repeated auth_method is invalid", async () => {
    const res = await put("atlassian", OAUTH_APP, "?auth_method=bogus&auth_method=oauth");
    expect(res.status).toBe(400);
    expect(spies.save).not.toHaveBeenCalled();
    expect(rows("atlassian")).toHaveLength(0);
  });

  it("returns the shared body-validator 400 for malformed JSON with a valid auth_method and writes nothing", async () => {
    const { res } = putRaw("atlassian", "{not json", "?auth_method=oauth");
    const response = await res;
    expect(response.status).toBe(400);
    expect(((await response.json()) as { error: string }).error).not.toMatch(/^auth_method must be one of/);
    expect(spies.save).not.toHaveBeenCalled();
    expect(rows("atlassian")).toHaveLength(0);
  });
});

describe("integration status auth_method through the routes", () => {
  async function getStatus(name: string): Promise<Record<string, unknown>> {
    const res = await GET(
      new NextRequest(`http://localhost/api/v1/integrations/${name}`),
      { params: Promise.resolve({ name }) },
    );
    expect(res.status).toBe(200);
    return (await res.json()) as Record<string, unknown>;
  }

  it("PUT and GET return the stored oauth mode", async () => {
    const res = await put("atlassian", OAUTH_APP, "?auth_method=oauth");
    expect(((await res.json()) as { auth_method?: string }).auth_method).toBe("oauth");
    expect((await getStatus("atlassian")).auth_method).toBe("oauth");
  });

  it("PUT and GET return the stored api_key mode", async () => {
    const res = await put("atlassian", API_TOKEN, "?auth_method=api_key");
    expect(((await res.json()) as { auth_method?: string }).auth_method).toBe("api_key");
    expect((await getStatus("atlassian")).auth_method).toBe("api_key");
  });

  it("GET omits auth_method for an integration with no saved row", async () => {
    expect(await getStatus("atlassian")).not.toHaveProperty("auth_method");
  });
});
