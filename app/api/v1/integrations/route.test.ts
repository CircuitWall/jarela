import { describe, it, expect } from "vitest";
import { GET } from "./route";
import { INTEGRATIONS } from "@/lib/stores/integrations";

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
});
