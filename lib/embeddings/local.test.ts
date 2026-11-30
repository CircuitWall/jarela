import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { join, sep } from "node:path";
import { LOCAL_EMBEDDING_DIMENSIONS, LOCAL_EMBEDDING_MODEL_ID } from "./constants";

const mocks = vi.hoisted(() => {
  const tokenizer = Object.assign(vi.fn(), { decode: vi.fn() });
  const extractor = Object.assign(vi.fn(), { tokenizer });
  return {
    env: {} as Record<string, unknown>,
    pipeline: vi.fn(),
    tokenizer,
    extractor,
    requireRuntimePackage: vi.fn(),
  };
});

vi.mock("@/lib/dependencies/runtime-package", () => ({
  requireRuntimePackage: mocks.requireRuntimePackage,
  loadRuntimePackage: mocks.requireRuntimePackage,
  RuntimePackageUnavailableError: class RuntimePackageUnavailableError extends Error {},
}));
vi.mock("./local-model", () => ({ requireLocalModelRoot: () => modelRoot }));

const modelRoot = `${join("data", "models", "local-embedding")}${sep}`;
const { embedLocally, splitIntoTokenWindows } = await import("./local");

// These cases cover the in-process implementation (the worker fallback):
// disable the inference worker so nothing is spawned and the assertions stay
// deterministic. Worker coverage lives in local-inference-worker.test.ts.
const previousWorkerEnv = process.env.JARELA_LOCAL_EMBEDDING_WORKER;
beforeEach(() => {
  process.env.JARELA_LOCAL_EMBEDDING_WORKER = "0";
  const globals = globalThis as typeof globalThis & { __jarelaLocalEmbeddingPipeline?: Promise<unknown> };
  globals.__jarelaLocalEmbeddingPipeline = undefined;
  mocks.env.allowRemoteModels = true;
  mocks.requireRuntimePackage.mockReset().mockReturnValue({ env: mocks.env, pipeline: mocks.pipeline });
  mocks.pipeline.mockReset().mockResolvedValue(mocks.extractor);
  mocks.tokenizer.mockReset().mockImplementation(() => ({
    input_ids: { tolist: () => [Array.from({ length: 600 }, (_, index) => index + 1)] },
  }));
  mocks.tokenizer.decode.mockReset().mockImplementation((ids: number[]) => `window-${ids.length}`);
  mocks.extractor.mockReset().mockImplementation(async (texts: string[]) => ({
    tolist: () => texts.map(() => new Array(LOCAL_EMBEDDING_DIMENSIONS).fill(1)),
  }));
});

afterEach(() => {
  if (previousWorkerEnv === undefined) delete process.env.JARELA_LOCAL_EMBEDDING_WORKER;
  else process.env.JARELA_LOCAL_EMBEDDING_WORKER = previousWorkerEnv;
});

describe("local embedding model", () => {
  it("splits long token sequences into overlapping bounded windows", () => {
    const windows = splitIntoTokenWindows(Array.from({ length: 600 }, (_, index) => index));
    expect(windows.map((window) => window.length)).toEqual([500, 132]);
    expect(windows[0].slice(-32)).toEqual(windows[1].slice(0, 32));
    expect(windows.flat().length).toBeGreaterThan(600);
  });

  it("loads local-only q8 inference and aggregates all windows to one normalized vector per input", async () => {
    const vectors = await embedLocally(["long text", "another long text"], "passage");

    expect(mocks.pipeline).toHaveBeenCalledWith("feature-extraction", LOCAL_EMBEDDING_MODEL_ID, { dtype: "q8" });
    expect(mocks.env.allowRemoteModels).toBe(false);
    expect(mocks.env.allowLocalModels).toBe(true);
    expect(mocks.env.localModelPath).toBe(modelRoot);
    expect(mocks.tokenizer).toHaveBeenCalledTimes(2);
    expect(mocks.extractor).toHaveBeenCalledTimes(1);
    expect(mocks.extractor.mock.calls[0][0]).toEqual([
      "passage: window-500",
      "passage: window-132",
      "passage: window-500",
      "passage: window-132",
    ]);
    expect(vectors).toHaveLength(2);
    expect(vectors[0]).toHaveLength(LOCAL_EMBEDDING_DIMENSIONS);
    expect(Math.sqrt(vectors[0].reduce((sum, value) => sum + value * value, 0))).toBeCloseTo(1, 6);
  });

  it("uses the query prefix for retrieval text", async () => {
    await embedLocally(["recherche documentaire"], "query");

    expect(mocks.extractor.mock.calls[0][0]).toEqual([
      "query: window-500",
      "query: window-132",
    ]);
  });

  it("averages windows from multiple inference batches into one vector", async () => {
    mocks.tokenizer.mockReset().mockImplementation(() => ({
      input_ids: { tolist: () => [Array.from({ length: 2_000 }, (_, index) => index)] },
    }));
    mocks.tokenizer.decode.mockReset().mockImplementation((ids: number[]) => `window-${ids[0]}`);
    mocks.extractor.mockReset().mockImplementation(async (texts: string[]) => ({
      tolist: () => texts.map((text) => {
        const start = Number(text.split("-")[1]);
        const vector = new Array(LOCAL_EMBEDDING_DIMENSIONS).fill(0);
        vector[start % LOCAL_EMBEDDING_DIMENSIONS] = start + 1;
        return vector;
      }),
    }));

    const vectors = await embedLocally(["one long input"], "passage");

    // 2,000 tokens → five windows (500, then four of 500 with 32 overlap);
    // five windows exceed the batch size of four, so inference runs twice.
    expect(mocks.extractor).toHaveBeenCalledTimes(2);
    expect(mocks.extractor.mock.calls.map(([texts]) => (texts as string[]).length)).toEqual([4, 1]);

    const starts = [0, 468, 936, 1_404, 1_872];
    const tokenCounts = [500, 468, 468, 468, 96];
    const expected = new Array<number>(LOCAL_EMBEDDING_DIMENSIONS).fill(0);
    let totalWeight = 0;
    starts.forEach((start, index) => {
      expected[start % LOCAL_EMBEDDING_DIMENSIONS] += (start + 1) * tokenCounts[index];
      totalWeight += tokenCounts[index];
    });
    const averaged = expected.map((value) => value / totalWeight);
    const norm = Math.sqrt(averaged.reduce((sum, value) => sum + value * value, 0));
    const normalized = averaged.map((value) => value / norm);
    expect(vectors).toHaveLength(1);
    vectors[0].forEach((value, index) => expect(value).toBeCloseTo(normalized[index], 10));
    expect(Math.sqrt(vectors[0].reduce((sum, value) => sum + value * value, 0))).toBeCloseTo(1, 6);
  });

  it("yields to the timer phase while preparing many texts", async () => {
    const timeoutSpy = vi.spyOn(globalThis, "setTimeout");
    try {
      const vectors = await embedLocally(
        Array.from({ length: 9 }, (_, index) => `text ${index}`),
        "passage",
      );
      const timerYields = timeoutSpy.mock.calls.filter((call) => call[1] === 0);
      expect(timerYields.length).toBeGreaterThan(0);
      expect(vectors).toHaveLength(9);
      vectors.forEach((vector) => {
        expect(Math.sqrt(vector.reduce((sum, value) => sum + value * value, 0))).toBeCloseTo(1, 6);
      });
    } finally {
      timeoutSpy.mockRestore();
    }
  });

  it("reports a missing runtime instead of crashing, without memoising the failure", async () => {
    mocks.requireRuntimePackage.mockReset().mockImplementation(() => {
      throw new Error('Local embeddings needs the "@huggingface/transformers" package, which is not installed.');
    });

    await expect(embedLocally(["hello"], "passage")).rejects.toThrow(/@huggingface\/transformers/);

    mocks.requireRuntimePackage.mockReturnValue({ env: mocks.env, pipeline: mocks.pipeline });
    const vectors = await embedLocally(["hello"], "passage");
    expect(vectors).toHaveLength(1);
    expect(mocks.requireRuntimePackage).toHaveBeenCalledTimes(2);
  });
});
