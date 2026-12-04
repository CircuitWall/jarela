import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NextRequest } from "next/server";

const tmpRoot = mkdtempSync(join(tmpdir(), "jarela-test-tool-config-route-"));
process.env.JARELA_DB_DIR = tmpRoot;
afterAll(() => {
  try { rmSync(tmpRoot, { recursive: true, force: true }); } catch { /* */ }
});

vi.mock("@/lib/tools", () => ({ getBuiltinToolNames: () => [] }));
vi.mock("@/lib/tools/runtime/external", () => ({
  loadExternalTools: () => ({
    configs: new Map([["mytool", [{ key: "base_url", type: "string" }, { key: "timeout_ms", type: "number" }]]]),
  }),
}));

const { PUT } = await import("./route");
const { getToolConfig, setToolConfig, deleteToolConfig } = await import("@/lib/stores/tool-config");

const put = (values: Record<string, string>) => PUT(
  new NextRequest("http://localhost/api/v1/extensions/tools/mytool/config", {
    method: "PUT", body: JSON.stringify({ values }), headers: { "content-type": "application/json" },
  }),
  { params: Promise.resolve({ name: "mytool" }) },
);

beforeEach(() => {
  deleteToolConfig("mytool", "base_url");
  deleteToolConfig("mytool", "timeout_ms");
});

describe("PUT /api/v1/extensions/tools/[name]/config", () => {
  it("applies every declared slot and clears empty strings", async () => {
    setToolConfig("mytool", "timeout_ms", "100");
    const res = await put({ base_url: "https://api.example.com", timeout_ms: "" });
    expect(res.status).toBe(200);
    expect(getToolConfig("mytool", "base_url")).toBe("https://api.example.com");
    expect(getToolConfig("mytool", "timeout_ms")).toBeNull();
  });

  it("rejects an undeclared slot without applying the declared slots before it", async () => {
    setToolConfig("mytool", "timeout_ms", "100");
    const res = await put({ base_url: "https://api.example.com", timeout_ms: "", unknown_slot: "x" });
    expect(res.status).toBe(400);
    expect(getToolConfig("mytool", "base_url")).toBeNull();
    expect(getToolConfig("mytool", "timeout_ms")).toBe("100");
  });
});
