// Local embedding inference in a worker thread.
//
// ONNX inference for the bundled model used to run on the Node main thread:
// one batch blocked every HTTP handler, SSE stream, and timer for hundreds of
// milliseconds (ADR-0093, amended 2026-11-30). This worker owns the pipeline
// and the inference loop, so the server loop stays responsive. The main
// thread keeps `embedLocallyInProcess` as the fallback for when the worker
// file or the on-demand runtime is unavailable, and imports the windowing and
// averaging helpers below so both paths produce identical vectors.
//
// This file is a plain ESM entry with no application TypeScript imports: it is
// spawned by path at runtime, not bundled through the application module
// graph. @huggingface/transformers is an on-demand runtime package (ADR-0122),
// so it is resolved with createRequire exactly like
// lib/dependencies/runtime-package.ts.
import { createRequire } from "node:module";
import { join } from "node:path";
import { parentPort, workerData } from "node:worker_threads";

const DEFAULT_MODEL_ID = "Xenova/multilingual-e5-small";
const DEFAULT_DIMENSIONS = 384;
const DEFAULT_MAX_CONTENT_TOKENS = 500;
const DEFAULT_OVERLAP = 32;
const DEFAULT_BATCH_SIZE = 4;
const DEFAULT_PACKAGE_NAME = "@huggingface/transformers";
const STOPPED_MESSAGE = "local inference worker stopped";

/**
 * Match `RuntimePackageUnavailableError` from
 * lib/dependencies/runtime-package.ts. The class cannot be imported here (this
 * file runs outside the app module graph), so the main thread rebuilds the
 * real class from the serialized name and packageName.
 * @param {string} packageName
 * @returns {Error & { packageName: string }}
 */
export function createRuntimePackageUnavailableError(packageName) {
  const error = new Error(
    `Local embeddings needs the "${packageName}" package, which is not installed. ` +
    `Install it from Settings → Tools → Packages (or run "npm install --save ${packageName}" in the Jarela packages directory).`,
  );
  error.name = "RuntimePackageUnavailableError";
  error.packageName = packageName;
  return error;
}

/**
 * Resolve @huggingface/transformers the same way
 * lib/dependencies/runtime-package.ts does: managed packages dir first, then
 * the app root. An operator-set packages dir is authoritative, so a
 * JARELA_PACKAGES_DIR that lacks the package fails instead of silently using
 * a developer checkout.
 * @param {{ packagesDir?: string, appRoot?: string, packageName?: string }} data
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {Record<string, any>}
 */
export function resolveTransformersPackage(data, env = process.env) {
  const packageName = data.packageName || DEFAULT_PACKAGE_NAME;
  if (data.packagesDir) {
    try {
      const managed = createRequire(join(data.packagesDir, "_anchor"));
      return managed(managed.resolve(join(data.packagesDir, "node_modules", packageName)));
    } catch {
      // Fall through to the app root unless the packages dir was operator-set.
    }
  }
  if (env.JARELA_PACKAGES_DIR && env.JARELA_PACKAGES_DIR.trim()) {
    throw createRuntimePackageUnavailableError(packageName);
  }
  if (data.appRoot) {
    try {
      const app = createRequire(join(data.appRoot, "package.json"));
      return app(app.resolve(packageName));
    } catch {
      // Not installed anywhere — report the actionable error below.
    }
  }
  throw createRuntimePackageUnavailableError(packageName);
}

/**
 * Serialize an arbitrary error for `postMessage`. Structured clone does not
 * carry custom own properties on Error instances, so the protocol uses a plain
 * object; the main thread rebuilds the error.
 * @param {unknown} error
 * @returns {{ name: string, message: string, packageName?: string, transient?: boolean }}
 */
export function serializeWorkerError(error) {
  const source = error instanceof Error ? error : {};
  const payload = { name: source.name || "Error", message: source.message || String(error) };
  if (source.packageName) payload.packageName = source.packageName;
  if (source.transient === true) payload.transient = true;
  return payload;
}

/**
 * Split a token sequence into overlapping bounded windows.
 * @param {readonly number[]} tokenIds
 * @param {number} windowSize
 * @param {number} overlap
 * @returns {number[][]}
 */
export function splitIntoTokenWindows(tokenIds, windowSize, overlap) {
  if (windowSize <= 0 || overlap < 0 || overlap >= windowSize) {
    throw new RangeError("token window must be positive and overlap must be smaller than the window");
  }
  const windows = [];
  const stride = windowSize - overlap;
  for (let start = 0; start < tokenIds.length; start += stride) {
    const window = tokenIds.slice(start, start + windowSize);
    windows.push(window);
    if (start + windowSize >= tokenIds.length) break;
  }
  return windows;
}

function tokenIdsFor(text, tokenizer) {
  const encoded = tokenizer(text, { add_special_tokens: false, truncation: false });
  const rows = encoded.input_ids.tolist();
  return (rows[0] || []).map((id) => Number(id));
}

function normalize(vector) {
  let normSquared = 0;
  for (const value of vector) {
    if (!Number.isFinite(value)) throw new Error("local embedding contains a non-finite value");
    normSquared += value * value;
  }
  const norm = Math.sqrt(normSquared);
  if (norm === 0) throw new Error("local embedding returned a zero vector");
  return vector.map((value) => value / norm);
}

/**
 * Point the transformers runtime at the local model directory (no remote
 * fetches) and build the q8 feature-extraction pipeline. Shared with the
 * in-process fallback in local.ts.
 * @param {any} transformers the resolved `@huggingface/transformers` module
 * @param {string} modelRoot
 * @param {string} modelId
 */
export function createFeatureExtractor(transformers, modelRoot, modelId) {
  const { env, pipeline } = transformers;
  env.localModelPath = modelRoot;
  env.allowRemoteModels = false;
  env.allowLocalModels = true;
  return pipeline("feature-extraction", modelId, { dtype: "q8" });
}

/**
 * @typedef {object} EmbedHooks
 * @property {(textIndex: number) => Promise<void> | undefined} [afterPrepare] runs after each text is windowed; return a promise to yield
 * @property {(run: () => Promise<any>) => Promise<any>} [infer] wraps each inference batch
 * @property {() => Promise<void> | void} [afterBatch] runs after each inference batch
 * @property {() => boolean} [shouldStop] polled before each inference batch; true abandons the rest of the call
 */

/**
 * Window, embed, and average texts: one vector per text, the windows'
 * mean-pooled vectors weighted by token count, then L2-normalized. The worker
 * runs off the main thread and passes no hooks, so it never yields between
 * texts or batches; the in-process fallback in local.ts (`embedLocallyInProcess`)
 * passes hooks that yield and label each blocking region.
 * @param {any} extractor
 * @param {string[]} texts
 * @param {"query" | "passage"} task
 * @param {{ dimensions: number, maxContentTokens: number, overlap: number, batchSize: number }} options
 * @param {EmbedHooks} [hooks]
 * @returns {Promise<number[][]>}
 */
export async function embedTextsInWorker(extractor, texts, task, options, hooks = {}) {
  if (texts.length === 0) return [];
  const { dimensions, maxContentTokens, overlap, batchSize } = options;
  const infer = hooks.infer || ((run) => run());
  const sums = texts.map(() => new Array(dimensions).fill(0));
  const weights = texts.map(() => 0);
  const windows = [];
  const windowRefs = [];

  for (let textIndex = 0; textIndex < texts.length; textIndex++) {
    const tokenIds = tokenIdsFor(texts[textIndex], extractor.tokenizer);
    const tokenWindows = splitIntoTokenWindows(tokenIds, maxContentTokens, overlap);
    for (let windowIndex = 0; windowIndex < tokenWindows.length; windowIndex++) {
      const tokenWindow = tokenWindows[windowIndex];
      windows.push(`${task}: ${extractor.tokenizer.decode(tokenWindow, { skip_special_tokens: true })}`);
      const tokenCount = tokenWindow.length - (windowIndex > 0 ? overlap : 0);
      windowRefs.push({ textIndex, tokenCount });
    }
    const pause = hooks.afterPrepare?.(textIndex);
    if (pause) await pause;
  }

  for (let offset = 0; offset < windows.length; offset += batchSize) {
    // The only safe place to stop: between native ONNX calls (see startLocalInferenceWorker).
    if (hooks.shouldStop?.()) throw new Error(STOPPED_MESSAGE);
    const batchWindows = windows.slice(offset, offset + batchSize);
    const vectors = (await infer(() => extractor(batchWindows, {
      pooling: "mean",
      normalize: false,
      truncation: false,
    }))).tolist();
    if (vectors.length !== batchWindows.length) {
      throw new Error(`local embedding returned ${vectors.length}/${batchWindows.length} vectors`);
    }
    for (let batchIndex = 0; batchIndex < vectors.length; batchIndex++) {
      const vector = vectors[batchIndex];
      if (vector.length !== dimensions) {
        throw new Error(`local embedding returned ${vector.length} dimensions; expected ${dimensions}`);
      }
      const ref = windowRefs[offset + batchIndex];
      for (let dimension = 0; dimension < vector.length; dimension++) {
        sums[ref.textIndex][dimension] += vector[dimension] * ref.tokenCount;
      }
      weights[ref.textIndex] += ref.tokenCount;
    }
    if (hooks.afterBatch) await hooks.afterBatch();
  }

  return sums.map((vector, index) => {
    if (weights[index] === 0) throw new Error("cannot embed empty text with the local model");
    return normalize(vector.map((value) => value / weights[index]));
  });
}

function normalizeOptions(data) {
  return {
    modelRoot: data.modelRoot,
    modelId: data.modelId || DEFAULT_MODEL_ID,
    dimensions: data.dimensions || DEFAULT_DIMENSIONS,
    maxContentTokens: data.maxContentTokens || DEFAULT_MAX_CONTENT_TOKENS,
    overlap: data.overlap ?? DEFAULT_OVERLAP,
    batchSize: data.batchSize || DEFAULT_BATCH_SIZE,
    packageName: data.packageName || DEFAULT_PACKAGE_NAME,
    packagesDir: data.packagesDir,
    appRoot: data.appRoot,
  };
}

function postResponse(port, payload, transfer) {
  try {
    port.postMessage(payload, transfer);
  } catch {
    // The main thread terminated the worker; nobody is listening any more.
  }
}

function toFlatVectors(vectors, dimensions) {
  const flat = new Float32Array(vectors.length * dimensions);
  for (let index = 0; index < vectors.length; index++) {
    flat.set(vectors[index], index * dimensions);
  }
  return flat;
}

/**
 * Wire a worker port to the embedding pipeline. Exported so a test can drive
 * the protocol without spawning a thread; importing this file in the main
 * thread never auto-runs anything because `parentPort` is null there.
 *
 * Shutdown is cooperative: the main thread posts `{ type: "stop" }` instead of
 * calling `worker.terminate()`. Terminating a thread while onnxruntime-node is
 * inside a native call aborts the whole server process (the addon throws a C++
 * `Napi::Error` from its own catch handler once the isolate is terminating), so
 * the worker finishes the batch in flight, skips the rest, and closes its port
 * to let the thread exit on its own.
 * @param {import("node:worker_threads").MessagePort | import("node:worker_threads").parentPort} port
 * @param {Record<string, any>} data
 */
export function startLocalInferenceWorker(port, data) {
  const options = normalizeOptions(data);
  /** @type {Promise<any> | null} */
  let extractorPromise = null;
  /** @type {Promise<void>} */
  let chain = Promise.resolve();
  let stopping = false;

  function getExtractor() {
    if (!extractorPromise) {
      const loading = Promise.resolve().then(() => (
        createFeatureExtractor(resolveTransformersPackage(options), options.modelRoot, options.modelId)
      ));
      extractorPromise = loading;
      // Do not memoise a failure: installing the runtime later must recover
      // without restarting the worker.
      loading.catch(() => {
        if (extractorPromise === loading) extractorPromise = null;
      });
    }
    return extractorPromise;
  }

  async function handleRequest(message) {
    const id = message ? message.id : undefined;
    try {
      if (stopping) throw new Error(STOPPED_MESSAGE);
      const texts = message && Array.isArray(message.texts) ? message.texts : [];
      const task = message && message.task === "query" ? "query" : "passage";
      const extractor = await getExtractor();
      const vectors = await embedTextsInWorker(extractor, texts, task, options, { shouldStop: () => stopping });
      const flat = toFlatVectors(vectors, options.dimensions);
      postResponse(port, { id, vectors: flat, dimensions: options.dimensions }, [flat.buffer]);
    } catch (error) {
      postResponse(port, { id, error: serializeWorkerError(error) });
    }
  }

  port.on("message", (message) => {
    if (message && message.type === "stop") {
      stopping = true;
      // Close only after the request in flight settles, so no native call is
      // still running when the thread winds down.
      chain = chain.then(() => port.close(), () => port.close());
      return;
    }
    // Requests are serialized so a single extractor is never invoked
    // concurrently; the chain also absorbs any unexpected rejection.
    chain = chain.then(() => handleRequest(message), () => handleRequest(message));
  });
}

// local.ts also imports the shared helpers above; only a thread spawned by
// local.ts (whose workerData always carries modelRoot) starts the protocol.
if (parentPort && typeof workerData?.modelRoot === "string") {
  startLocalInferenceWorker(parentPort, workerData);
}
