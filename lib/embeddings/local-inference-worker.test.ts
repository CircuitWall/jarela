import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { LOCAL_EMBEDDING_DIMENSIONS } from "./constants";

const workerFile = fileURLToPath(new URL("./local-inference-worker.mjs", import.meta.url));
const modelRoot = `${join(tmpdir(), "jarela-worker-test-model")}${sep}`;

vi.mock("./local-model", () => ({ requireLocalModelRoot: () => modelRoot }));

// Lets a case pretend no worker file exists on disk. The mock applies to this
// test's module graph only; the real worker thread runs the real file.
const fsControl = vi.hoisted(() => ({ hideWorkerFiles: false }));
vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return {
    ...actual,
    existsSync: (path: import("node:fs").PathLike) => {
      if (fsControl.hideWorkerFiles && String(path).endsWith("local-inference-worker.mjs")) return false;
      return actual.existsSync(path);
    },
  };
});

const { embedLocally, _stopLocalInferenceWorkerForTests } = await import("./local");
const { RuntimePackageUnavailableError } = await import("@/lib/dependencies/runtime-package");

// A deterministic stand-in for @huggingface/transformers: one token per
// character, decode joins ids, and the extractor derives a stable 384-value
// vector from the decoded window text. Both the worker and the in-process
// path load this same package file, so their outputs are comparable. The
// marker file records which thread actually ran inference (0 = main thread,
// non-zero = a worker), so a fallback test can prove which path served it.
const FAKE_PACKAGE_SOURCE = `
const fs = require("node:fs");
const { threadId } = require("node:worker_threads");
const marker = process.env.JARELA_WORKER_TEST_MARKER;
function mark(label) {
  if (marker) fs.appendFileSync(marker, label + " thread=" + threadId + "\\n");
}
mark("load");

const env = {};

function tokenIds(text) {
  const ids = [];
  for (let index = 0; index < text.length; index++) {
    ids.push((text.charCodeAt(index) % 30000) + 1);
  }
  return ids;
}

function tokenizer(text) {
  return { input_ids: { tolist: () => [tokenIds(text)] } };
}

tokenizer.decode = (ids) => ids.join(" ");

function vectorFor(text) {
  const vector = new Array(${LOCAL_EMBEDDING_DIMENSIONS}).fill(0);
  for (let index = 0; index < text.length; index++) {
    vector[index % ${LOCAL_EMBEDDING_DIMENSIONS}] += (text.charCodeAt(index) % 97) + 1;
  }
  vector[0] += 1;
  return vector;
}

async function pipeline(task, model, options) {
  const extractor = async (texts) => {
    mark("extract");
    return { tolist: () => texts.map(vectorFor) };
  };
  extractor.tokenizer = tokenizer;
  return extractor;
}

module.exports = { env, pipeline };
`;

let root = "";
let markerFile = "";
let packagesDir = "";
let emptyPackagesDir = "";
let brokenWorkerFile = "";

const savedEnv = {
  worker: process.env.JARELA_LOCAL_EMBEDDING_WORKER,
  path: process.env.JARELA_LOCAL_EMBEDDING_WORKER_PATH,
  packages: process.env.JARELA_PACKAGES_DIR,
};

function resetInProcessPipeline(): void {
  const globals = globalThis as typeof globalThis & { __jarelaLocalEmbeddingPipeline?: Promise<unknown> };
  globals.__jarelaLocalEmbeddingPipeline = undefined;
}

function markerText(): string {
  try {
    return readFileSync(markerFile, "utf8");
  } catch {
    return "";
  }
}

function expectUnitVectors(vectors: number[][], expectedCount: number): void {
  expect(vectors).toHaveLength(expectedCount);
  for (const vector of vectors) {
    expect(vector).toHaveLength(LOCAL_EMBEDDING_DIMENSIONS);
    expect(Math.sqrt(vector.reduce((sum, value) => sum + value * value, 0))).toBeCloseTo(1, 6);
  }
}

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "jarela-worker-test-"));
  markerFile = join(root, "inference-marker.log");
  packagesDir = join(root, "packages");
  emptyPackagesDir = join(root, "empty-packages");
  brokenWorkerFile = join(root, "broken-worker.mjs");

  const packageDir = join(packagesDir, "node_modules", "@huggingface", "transformers");
  mkdirSync(packageDir, { recursive: true });
  mkdirSync(emptyPackagesDir, { recursive: true });
  writeFileSync(join(packageDir, "package.json"), JSON.stringify({
    name: "@huggingface/transformers",
    version: "0.0.0-test",
    main: "index.js",
  }));
  writeFileSync(join(packageDir, "index.js"), FAKE_PACKAGE_SOURCE);
  writeFileSync(brokenWorkerFile, 'throw new Error("worker failed to start");\n');
});

beforeEach(async () => {
  await _stopLocalInferenceWorkerForTests();
  fsControl.hideWorkerFiles = false;
  resetInProcessPipeline();
  rmSync(markerFile, { force: true });
  delete process.env.JARELA_LOCAL_EMBEDDING_WORKER;
  delete process.env.JARELA_LOCAL_EMBEDDING_WORKER_PATH;
  // An operator-set packages dir is authoritative, so the worker never falls
  // back to whatever happens to be installed in this checkout.
  process.env.JARELA_PACKAGES_DIR = packagesDir;
  process.env.JARELA_WORKER_TEST_MARKER = markerFile;
});

afterEach(async () => {
  await _stopLocalInferenceWorkerForTests();
  fsControl.hideWorkerFiles = false;
});

afterAll(() => {
  if (savedEnv.worker === undefined) delete process.env.JARELA_LOCAL_EMBEDDING_WORKER;
  else process.env.JARELA_LOCAL_EMBEDDING_WORKER = savedEnv.worker;
  if (savedEnv.path === undefined) delete process.env.JARELA_LOCAL_EMBEDDING_WORKER_PATH;
  else process.env.JARELA_LOCAL_EMBEDDING_WORKER_PATH = savedEnv.path;
  if (savedEnv.packages === undefined) delete process.env.JARELA_PACKAGES_DIR;
  else process.env.JARELA_PACKAGES_DIR = savedEnv.packages;
  delete process.env.JARELA_WORKER_TEST_MARKER;
  try { rmSync(root, { recursive: true, force: true }); } catch { /* Windows may hold the dir */ }
});

describe("local inference worker", () => {
  it("matches the in-process output, including multi-window and multi-batch text", async () => {
    process.env.JARELA_LOCAL_EMBEDDING_WORKER = "1";
    process.env.JARELA_LOCAL_EMBEDDING_WORKER_PATH = workerFile;

    const texts = [
      "short passage about local inference",
      // ~2,900 characters → seven 500-token windows, so the worker's batch
      // size of four is exercised more than once.
      "the local inference worker keeps the server responsive. ".repeat(50),
    ];

    const workerVectors = await embedLocally(texts, "passage");

    expectUnitVectors(workerVectors, texts.length);
    // Inference happened on a worker thread, not the main thread.
    expect(markerText()).toMatch(/extract thread=[1-9]\d*/);
    expect(markerText()).not.toMatch(/extract thread=0/);

    await _stopLocalInferenceWorkerForTests();
    process.env.JARELA_LOCAL_EMBEDDING_WORKER = "0";
    resetInProcessPipeline();
    const inProcessVectors = await embedLocally(texts, "passage");

    expectUnitVectors(inProcessVectors, texts.length);
    expect(markerText()).toMatch(/extract thread=0/);
    for (let index = 0; index < texts.length; index++) {
      for (let dimension = 0; dimension < LOCAL_EMBEDDING_DIMENSIONS; dimension++) {
        expect(workerVectors[index][dimension]).toBeCloseTo(inProcessVectors[index][dimension], 6);
      }
    }
  });

  it("maps a missing runtime package to RuntimePackageUnavailableError", async () => {
    process.env.JARELA_LOCAL_EMBEDDING_WORKER = "1";
    process.env.JARELA_LOCAL_EMBEDDING_WORKER_PATH = workerFile;
    process.env.JARELA_PACKAGES_DIR = emptyPackagesDir;

    const error = await embedLocally(["hello"], "passage").then(
      () => null,
      (failure: unknown) => failure,
    );

    expect(error).toBeInstanceOf(RuntimePackageUnavailableError);
    const runtimeError = error as InstanceType<typeof RuntimePackageUnavailableError>;
    expect(runtimeError.packageName).toBe("@huggingface/transformers");
    expect(runtimeError.name).toBe("RuntimePackageUnavailableError");
    expect(runtimeError.message).toMatch(
      /Local embeddings needs the "@huggingface\/transformers" package, which is not installed/,
    );
  });

  it("falls back to in-process inference when no worker file exists", async () => {
    process.env.JARELA_LOCAL_EMBEDDING_WORKER = "1";
    process.env.JARELA_LOCAL_EMBEDDING_WORKER_PATH = join(root, "missing", "local-inference-worker.mjs");
    fsControl.hideWorkerFiles = true;
    resetInProcessPipeline();

    const vectors = await embedLocally(["fallback text"], "passage");

    expectUnitVectors(vectors, 1);
    // The main thread produced the vectors; no worker could start.
    expect(markerText()).toMatch(/extract thread=0/);
    expect(markerText()).not.toMatch(/extract thread=[1-9]\d*/);
  });

  it("falls back to in-process inference when the worker fails to start", async () => {
    process.env.JARELA_LOCAL_EMBEDDING_WORKER = "1";
    process.env.JARELA_LOCAL_EMBEDDING_WORKER_PATH = brokenWorkerFile;
    resetInProcessPipeline();

    const vectors = await embedLocally(["fallback after crash"], "query");

    expectUnitVectors(vectors, 1);
    expect(markerText()).toMatch(/extract thread=0/);
    expect(markerText()).not.toMatch(/extract thread=[1-9]\d*/);
  });

  it("resolves the worker when the bundle provides a foreign URL class", async () => {
    process.env.JARELA_LOCAL_EMBEDDING_WORKER = "1";
    process.env.JARELA_LOCAL_EMBEDDING_WORKER_PATH = workerFile;
    // A Next.js server bundle can shadow the global URL with a class from
    // another realm. Worker-path resolution must not throw while building its
    // candidate list before trying the explicit or cwd paths.
    vi.stubGlobal("URL", class URL { constructor() {} });
    try {
      const vectors = await embedLocally(["bundled url"], "passage");

      expectUnitVectors(vectors, 1);
      expect(markerText()).toMatch(/extract thread=[1-9]\d*/);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
