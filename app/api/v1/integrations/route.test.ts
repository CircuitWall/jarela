import { describe, it, expect, afterEach } from "vitest";
import { GET } from "./route";
import { INTEGRATIONS, saveIntegration } from "@/lib/stores/integrations";
import { deleteCredential, listCredentials } from "@/lib/stores/credentials";

// tests/setup-data-dir.ts gives every test file its own JARELA_DB_DIR before
// this file's imports run, so static imports are safe here.

interface FieldDef {
  key: string;
  secret: boolean;
  required: boolean;
}
interface Definition {
  name: string;
  label: string;
  fields: FieldDef[];
  auth_method?: string;
  auth_modes?: unknown;
}

async function listDefinitions(): Promise<Definition[]> {
  const res = GET();
  const body = (await res.json()) as { definitions: Definition[] };
  return body.definitions;
}

describe("GET /api/v1/integrations", () => {
  it("responds with HTTP 200", () => {
    expect(GET().status).toBe(200);
  });

  it("lists atlassian by registry key with oauth auth_method and the display label", async () => {
    const defs = await listDefinitions();
    const atlassian = defs.find((d) => d.name === "atlassian");
    expect(atlassian).toBeDefined();
    expect(atlassian!.label).toBe("Atlassian (Jira + Confluence)");
    expect(atlassian!.name).not.toBe(atlassian!.label);
    expect(atlassian!.auth_method).toBe("oauth");
  });

  it("exposes optional OAuth app fields next to the required API-token fields", async () => {
    const defs = await listDefinitions();
    const fields = defs.find((d) => d.name === "atlassian")!.fields;
    const byKey = new Map(fields.map((f) => [f.key, f]));

    expect(byKey.get("client_id")).toMatchObject({ secret: false, required: false });
    expect(byKey.get("client_secret")).toMatchObject({ secret: true, required: false });
    for (const key of ["url", "email", "api_token"]) {
      expect(byKey.get(key), key).toMatchObject({ required: true });
    }
  });

  // These are the provider keys the UI button map recognises
  // (components/credentials/IntegrationCredentialActions.tsx). Adding an
  // OAuth integration requires updating both this list and that map.
  it("marks exactly the OAuth providers the UI button map recognises", async () => {
    const defs = await listDefinitions();
    const oauth = defs.filter((d) => d.auth_method === "oauth").map((d) => d.name).sort();
    expect(oauth).toEqual(["atlassian", "gmail", "outlook"]);
  });

  it("uses the INTEGRATIONS registry key as name for static integrations, never the label", async () => {
    const defs = await listDefinitions();
    for (const [key, def] of Object.entries(INTEGRATIONS)) {
      const entry = defs.find((d) => d.name === key);
      expect(entry, key).toBeDefined();
      expect(entry!.label).toBe(def.label);
    }
  });

  it("exposes the atlassian auth_modes and no other definition declares any", async () => {
    const defs = await listDefinitions();
    const atlassian = defs.find((d) => d.name === "atlassian")!;
    expect(atlassian.auth_modes).toEqual([
      {
        id: "api_key",
        label: expect.any(String),
        fields: ["url", "email", "api_token", "cloud_id"],
        required: ["url", "email", "api_token"],
      },
      {
        id: "oauth",
        label: expect.any(String),
        fields: ["client_id", "client_secret", "refresh_token", "url", "cloud_id"],
        required: ["client_id", "client_secret"],
      },
    ]);
    for (const def of defs.filter((d) => d.name !== "atlassian")) {
      expect("auth_modes" in def, def.name).toBe(false);
    }
  });

  it("returns auth_modes as a copy so mutating one response cannot change the next", async () => {
    const first = (await listDefinitions()).find((d) => d.name === "atlassian")!;
    const modes = first.auth_modes as { id: string; fields: string[]; required: string[] }[];
    modes[0].required.push("mutated");
    modes[0].fields.length = 0;
    modes.pop();

    const second = (await listDefinitions()).find((d) => d.name === "atlassian")!;
    const secondModes = second.auth_modes as { id: string; fields: string[]; required: string[] }[];
    expect(secondModes.map((m) => m.id)).toEqual(["api_key", "oauth"]);
    expect(secondModes[0].required).toEqual(["url", "email", "api_token"]);
    expect(secondModes[0].fields).toEqual(["url", "email", "api_token", "cloud_id"]);
  });
});

describe("GET /api/v1/integrations statuses auth_method", () => {
  afterEach(() => {
    for (const row of listCredentials({ type: "integration" })) deleteCredential(row.id);
  });

  type StatusEntry = { name: string; auth_method?: string };
  async function listStatuses(): Promise<StatusEntry[]> {
    const body = (await GET().json()) as { statuses: StatusEntry[] };
    return body.statuses;
  }

  it("includes the stored auth_method for a saved atlassian row and omits it for integrations with no row", async () => {
    const saved = saveIntegration(
      "atlassian",
      { client_id: "synthetic-client-id", client_secret: "synthetic-client-secret" },
      "oauth",
    );
    expect(saved).not.toHaveProperty("error");

    const statuses = await listStatuses();
    expect(statuses.find((s) => s.name === "atlassian")?.auth_method).toBe("oauth");
    const gmail = statuses.find((s) => s.name === "gmail");
    expect(gmail).toBeDefined();
    expect(gmail).not.toHaveProperty("auth_method");
  });
});
