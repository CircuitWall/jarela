import { afterAll, afterEach, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const tmpRoot = mkdtempSync(join(tmpdir(), "jarela-test-model-response-"));
process.env.JARELA_DB_DIR = tmpRoot;

const { deleteModelConfig, getModelConfig, listModelConfigs, upsertModelConfig } =
  await import("@/lib/stores/model-config");
const { modelConfigToResponse } = await import("./model-response");

afterEach(() => {
  for (const row of listModelConfigs()) deleteModelConfig(row.name);
});

afterAll(() => {
  try { rmSync(tmpRoot, { recursive: true, force: true }); } catch { /* */ }
});

it("merges a partial manual media override over the model's full profile", () => {
  upsertModelConfig("claude-audio", "anthropic", "claude-sonnet-4-6", {
    media: { audio: { native: true } },
  }, false);

  const response = modelConfigToResponse(getModelConfig("claude-audio")!);

  expect(response.capabilities).toMatchObject({ vision: true, files: true, audio: true });
  expect(response.media?.image).toMatchObject({ native: true, maxEdgePx: 1568 });
  expect(response.media?.pdf?.native).toBe(true);
  expect(response.media?.audio?.native).toBe(true);
  expect(response.capability_tags).toEqual(expect.arrayContaining(["modal:image", "modal:pdf", "modal:audio"]));
});

it("does not let a partial media detail override authorize vision", () => {
  upsertModelConfig("unknown-detail", "custom-provider", "corp-llm", {
    media: { image: { maxEdgePx: 2048 } },
  }, false);

  const response = modelConfigToResponse(getModelConfig("unknown-detail")!);

  expect(response.capabilities?.vision).toBe(false);
  expect(response.media?.image).toMatchObject({ native: "unknown", maxEdgePx: 2048 });
  expect(response.capability_tags).not.toContain("modal:image");
});
