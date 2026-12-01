import { describe, it, expect, afterAll } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const tmpRoot = mkdtempSync(join(tmpdir(), "jarela-test-integrations-route-"));
process.env.JARELA_DB_DIR = tmpRoot;

// Import after JARELA_DB_DIR is set so the route's store reads a temp DB.
const { GET } = await import("./route");
const { INTEGRATIONS } = await import("@/lib/stores/integrations");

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

afterAll(() => {
  try { rmSync(tmpRoot, { recursive: true, force: true }); } catch { /* */ }
});

describe("GET /api/v1/integrations", () => {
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
    const registryKeys = new Set(Object.keys(INTEGRATIONS));
    for (const def of defs) {
      expect(typeof def.name).toBe("string");
    }
    const staticDefs = defs.filter((d) => registryKeys.has(d.name));
    expect(staticDefs.length).toBe(registryKeys.size);
    for (const [key, def] of Object.entries(INTEGRATIONS)) {
      const entry = defs.find((d) => d.name === key);
      expect(entry, key).toBeDefined();
      expect(entry!.label).toBe(def.label);
    }
  });
});
