import { describe, it, expect, beforeEach } from "vitest";
import { NextRequest } from "next/server";
import { PUT } from "./route";
import { deleteCredential, listCredentials } from "@/lib/stores/credentials";

// tests/setup-data-dir.ts gives every test file its own JARELA_DB_DIR before
// this file's imports run, so static imports are safe here.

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
