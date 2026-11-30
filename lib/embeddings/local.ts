import { existsSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Worker } from "node:worker_threads";
import { LOCAL_EMBEDDING_DIMENSIONS, LOCAL_EMBEDDING_MODEL_ID } from "./constants";
import { requireLocalModelRoot } from "./local-model";
import { RuntimePackageUnavailableError, requireRuntimePackage } from "@/lib/dependencies/runtime-package";
import { withBlockingWorkAsync } from "@/lib/diagnostics/event-loop";
import { getPackagesDir } from "@/lib/tools/packages/packages-dir";
const MAX_CONTENT_TOKENS = 500;
const TOKEN_WINDOW_OVERLAP = 32;
// Each in-process batch runs ONNX inference on the Node main thread, so the
// whole batch blocks the event loop; the event-loop watchdog reports stalls at
// 1000ms. Four windows of the 512-token model stay under that threshold where
// the previous batch of 16 regularly froze the server for ~1.6s. Normal calls
// run in the inference worker; this batching only governs the fallback.
const INFERENCE_BATCH_SIZE = 4;
// Preparation (tokenize, window, decode) is synchronous per text and runs
// before the first labelled inference region. A document with hundreds of
// chunks then stalls the loop with no `embeddings:local-inference` region
// active, so yield on a timer boundary every few texts (or sooner once this
// slice exceeds 10ms). A setImmediate continuation can run before the timers
// phase and did not bound the observed max delay.
const PREPARE_YIELD_TEXTS = 8;
const PREPARE_YIELD_MS = 10;

// The worker is the normal path (ADR-0093 amendment); set
// JARELA_LOCAL_EMBEDDING_WORKER=0 to force the in-process fallback.
const WORKER_ENABLED_ENV = "JARELA_LOCAL_EMBEDDING_WORKER";
// Explicit worker path for tests and packaging; the resolver falls through to
// the cwd/standalone/module-relative candidates when it is unset.
const WORKER_PATH_ENV = "JARELA_LOCAL_EMBEDDING_WORKER_PATH";
const WORKER_PACKAGE_NAME = "@huggingface/transformers";
const WORKER_CAPABILITY = "Local embeddings";
const WORKER_REQUEST_TIMEOUT_MS = 5 * 60_000;
// A crashed worker (bad install, OOM, unloadable module) must not respawn on
// every embedding call; back off briefly, then let the next call try again.
const WORKER_FAILURE_COOLDOWN_MS = 60_000;
const LOG_TAG = "[embeddings]";

export type LocalEmbeddingTask = "query" | "passage";

interface TensorLike {
  tolist(): number[][];
}

interface TokenTensorLike {
  tolist(): Array<Array<number | bigint>>;
}

interface Tokenizer {
  (text: string, options: { add_special_tokens: false; truncation: false }): {
    input_ids: TokenTensorLike;
  };
  decode(ids: number[], options: { skip_special_tokens: true }): string;
}

interface FeatureExtractor {
  tokenizer: Tokenizer;
  (texts: string[], options: {
    pooling: "mean";
    normalize: false;
    truncation: false;
  }): Promise<TensorLike>;
}

interface WindowRef {
  textIndex: number;
  tokenCount: number;
}

interface WorkerErrorPayload {
  name?: string;
  message?: string;
  packageName?: string;
  transient?: boolean;
}

interface WorkerResponse {
  id?: number;
  vectors?: Float32Array;
  dimensions?: number;
  error?: WorkerErrorPayload;
}

interface PendingWorkerRequest {
  resolve: (vectors: ArrayLike<number>) => void;
  reject: (error: Error) => void;
  timeout: NodeJS.Timeout;
}

interface LocalInferenceWorkerState {
  worker: Worker | null;
  pending: Map<number, PendingWorkerRequest>;
  nextRequestId: number;
  /** Serializes calls so the worker holds at most one in-flight inference. */
  queue: Promise<void>;
  unavailableUntil: number;
  missingFileLogged: boolean;
}

const localGlobals = globalThis as typeof globalThis & {
  __jarelaLocalEmbeddingPipeline?: Promise<FeatureExtractor>;
  __jarelaLocalInferenceWorker?: LocalInferenceWorkerState;
};

/** Spawn/startup failures are handled by falling back in-process, not thrown. */
class LocalInferenceWorkerUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "LocalInferenceWorkerUnavailableError";
  }
}

function workerState(): LocalInferenceWorkerState {
  if (!localGlobals.__jarelaLocalInferenceWorker) {
    localGlobals.__jarelaLocalInferenceWorker = {
      worker: null,
      pending: new Map(),
      nextRequestId: 0,
      queue: Promise.resolve(),
      unavailableUntil: 0,
      missingFileLogged: false,
    };
  }
  return localGlobals.__jarelaLocalInferenceWorker;
}

async function getFeatureExtractor(): Promise<FeatureExtractor> {
  if (localGlobals.__jarelaLocalEmbeddingPipeline) return localGlobals.__jarelaLocalEmbeddingPipeline;
  // Throws (and starts the download) until the model is installed; resolve
  // it before caching so a missing model is not memoised as a failure.
  const modelRoot = requireLocalModelRoot();
  const loading = (async () => {
    // Resolved from the packages dir at call time (ADR-0122): the inference
    // runtime is an on-demand install, not a build-time dependency.
    const transformers = requireRuntimePackage<{
      env: { localModelPath: string; allowRemoteModels: boolean; allowLocalModels: boolean };
      pipeline: (task: string, model: string, options: { dtype: string }) => Promise<unknown>;
    }>("@huggingface/transformers", "Local embeddings");
    const { env, pipeline } = transformers;
    env.localModelPath = modelRoot;
    env.allowRemoteModels = false;
    env.allowLocalModels = true;
    return await pipeline("feature-extraction", LOCAL_EMBEDDING_MODEL_ID, {
      dtype: "q8",
    }) as unknown as FeatureExtractor;
  })();
  localGlobals.__jarelaLocalEmbeddingPipeline = loading;
  loading.catch(() => {
    if (localGlobals.__jarelaLocalEmbeddingPipeline === loading) localGlobals.__jarelaLocalEmbeddingPipeline = undefined;
  });
  return loading;
}

export function splitIntoTokenWindows(
  tokenIds: readonly number[],
  windowSize = MAX_CONTENT_TOKENS,
  overlap = TOKEN_WINDOW_OVERLAP,
): number[][] {
  if (windowSize <= 0 || overlap < 0 || overlap >= windowSize) {
    throw new RangeError("token window must be positive and overlap must be smaller than the window");
  }
  const windows: number[][] = [];
  const stride = windowSize - overlap;
  for (let start = 0; start < tokenIds.length; start += stride) {
    const window = tokenIds.slice(start, start + windowSize);
    windows.push(window);
    if (start + windowSize >= tokenIds.length) break;
  }
  return windows;
}

function tokenIdsFor(text: string, tokenizer: Tokenizer): number[] {
  const encoded = tokenizer(text, { add_special_tokens: false, truncation: false });
  const rows = encoded.input_ids.tolist();
  return (rows[0] ?? []).map((id) => Number(id));
}

function normalize(vector: number[]): number[] {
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
 * Main-thread inference. This is the fallback used when the inference worker
 * is disabled, missing, or fails to start; it keeps the original behavior,
 * including the measured batch size and the yields that bound each blocking
 * region. Tests set JARELA_LOCAL_EMBEDDING_WORKER=0 to exercise it directly.
 */
export async function embedLocallyInProcess(texts: string[], task: LocalEmbeddingTask): Promise<number[][]> {
  if (texts.length === 0) return [];
  const extractor = await getFeatureExtractor();
  const sums = texts.map(() => new Array<number>(LOCAL_EMBEDDING_DIMENSIONS).fill(0));
  const weights = texts.map(() => 0);
  const windows: string[] = [];
  const windowRefs: WindowRef[] = [];

  let prepareYieldAt = Date.now();
  for (let textIndex = 0; textIndex < texts.length; textIndex++) {
    const tokenIds = tokenIdsFor(texts[textIndex], extractor.tokenizer);
    const tokenWindows = splitIntoTokenWindows(tokenIds);
    for (let windowIndex = 0; windowIndex < tokenWindows.length; windowIndex++) {
      const tokenWindow = tokenWindows[windowIndex];
      windows.push(`${task}: ${extractor.tokenizer.decode(tokenWindow, { skip_special_tokens: true })}`);
      const tokenCount = tokenWindow.length - (windowIndex > 0 ? TOKEN_WINDOW_OVERLAP : 0);
      windowRefs.push({ textIndex, tokenCount });
    }
    if ((textIndex + 1) % PREPARE_YIELD_TEXTS === 0 || Date.now() - prepareYieldAt >= PREPARE_YIELD_MS) {
      prepareYieldAt = Date.now();
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
    }
  }

  for (let offset = 0; offset < windows.length; offset += INFERENCE_BATCH_SIZE) {
    const batchWindows = windows.slice(offset, offset + INFERENCE_BATCH_SIZE);
    const vectors = (await withBlockingWorkAsync("embeddings:local-inference", async () => extractor(batchWindows, {
      pooling: "mean",
      normalize: false,
      truncation: false,
    }))).tolist();
    if (vectors.length !== batchWindows.length) {
      throw new Error(`local embedding returned ${vectors.length}/${batchWindows.length} vectors`);
    }
    for (let batchIndex = 0; batchIndex < vectors.length; batchIndex++) {
      const vector = vectors[batchIndex];
      if (vector.length !== LOCAL_EMBEDDING_DIMENSIONS) {
        throw new Error(`local embedding returned ${vector.length} dimensions; expected ${LOCAL_EMBEDDING_DIMENSIONS}`);
      }
      const ref = windowRefs[offset + batchIndex];
      for (let dimension = 0; dimension < vector.length; dimension++) {
        sums[ref.textIndex][dimension] += vector[dimension] * ref.tokenCount;
      }
      weights[ref.textIndex] += ref.tokenCount;
    }
    // Let timers, HTTP handlers, and streams run between inference batches
    // instead of chaining every batch into one long blocking region. Harmless
    // after the final batch.
    await new Promise<void>((resolve) => setImmediate(resolve));
  }

  return sums.map((vector, index) => {
    if (weights[index] === 0) throw new Error("cannot embed empty text with the local model");
    return normalize(vector.map((value) => value / weights[index]));
  });
}

function workerEnabled(): boolean {
  return process.env[WORKER_ENABLED_ENV] !== "0";
}

function resolveWorkerPath(): string | null {
  const candidates = [
    process.env[WORKER_PATH_ENV],
    join(process.cwd(), "lib", "embeddings", "local-inference-worker.mjs"),
    join(process.cwd(), ".next", "standalone", "lib", "embeddings", "local-inference-worker.mjs"),
    fileURLToPath(new URL("./local-inference-worker.mjs", import.meta.url)),
  ];
  for (const candidate of candidates) {
    if (candidate && existsSync(candidate)) return candidate;
  }
  return null;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function spawnWorker(modelRoot: string): Worker {
  const state = workerState();
  const workerPath = resolveWorkerPath();
  if (!workerPath) {
    if (!state.missingFileLogged) {
      state.missingFileLogged = true;
      console.warn(`${LOG_TAG} local inference worker file not found; using in-process local embeddings`);
    }
    throw new LocalInferenceWorkerUnavailableError("local inference worker file not found");
  }

  let worker: Worker;
  try {
    worker = new Worker(workerPath, {
      workerData: {
        modelRoot,
        modelId: LOCAL_EMBEDDING_MODEL_ID,
        packagesDir: getPackagesDir(),
        appRoot: process.cwd(),
        dimensions: LOCAL_EMBEDDING_DIMENSIONS,
        maxContentTokens: MAX_CONTENT_TOKENS,
        overlap: TOKEN_WINDOW_OVERLAP,
        batchSize: INFERENCE_BATCH_SIZE,
        packageName: WORKER_PACKAGE_NAME,
      },
    });
  } catch (error) {
    state.unavailableUntil = Date.now() + WORKER_FAILURE_COOLDOWN_MS;
    console.warn(`${LOG_TAG} could not start the local inference worker; using in-process local embeddings (${errorText(error)})`);
    throw new LocalInferenceWorkerUnavailableError(`local inference worker could not start: ${errorText(error)}`);
  }

  state.worker = worker;
  worker.unref();
  worker.on("message", (message: WorkerResponse) => handleWorkerMessage(worker, message));
  worker.on("error", (error) => failWorker(worker, error instanceof Error ? error : new Error(String(error))));
  worker.on("exit", (code) => failWorker(worker, new Error(`local inference worker exited (code ${code})`)));
  return worker;
}

function failWorker(worker: Worker, error: Error): void {
  const state = workerState();
  if (state.worker !== worker) return;
  state.worker = null;
  state.unavailableUntil = Date.now() + WORKER_FAILURE_COOLDOWN_MS;
  const pending = [...state.pending.values()];
  state.pending.clear();
  for (const request of pending) {
    clearTimeout(request.timeout);
    request.reject(new LocalInferenceWorkerUnavailableError(`local inference worker failed: ${error.message}`));
  }
  worker.removeAllListeners("message");
  void worker.terminate().catch(() => undefined);
}

function workerErrorToError(payload: WorkerErrorPayload): Error {
  if (payload.name === "RuntimePackageUnavailableError") {
    // Rebuild the real class so callers and the job queue classify the
    // failure as retryable after the runtime is installed (ADR-0122).
    return new RuntimePackageUnavailableError(payload.packageName ?? WORKER_PACKAGE_NAME, WORKER_CAPABILITY);
  }
  const error = new Error(payload.message ?? "local inference worker failed");
  if (payload.name) error.name = payload.name;
  if (payload.transient === true) (error as Error & { transient?: boolean }).transient = true;
  return error;
}

function isNumericVectorPayload(value: unknown): value is ArrayLike<number> {
  // ArrayBuffer.isView checks internal slots, so it also accepts a typed
  // array created in another realm (vitest runs tests in a vm context).
  return ArrayBuffer.isView(value) && typeof (value as { length?: unknown }).length === "number";
}

function handleWorkerMessage(worker: Worker, message: WorkerResponse): void {
  const state = workerState();
  if (state.worker !== worker || typeof message?.id !== "number") return;
  const pending = state.pending.get(message.id);
  if (!pending) return;
  state.pending.delete(message.id);
  clearTimeout(pending.timeout);
  if (state.pending.size === 0) worker.unref();
  if (message.error) {
    pending.reject(workerErrorToError(message.error));
    return;
  }
  const vectors = message.vectors;
  if (!isNumericVectorPayload(vectors)) {
    pending.reject(new Error("local inference worker returned an invalid vector payload"));
    return;
  }
  pending.resolve(vectors);
}

function requestWorkerVectors(
  worker: Worker,
  texts: string[],
  task: LocalEmbeddingTask,
): Promise<ArrayLike<number>> {
  const state = workerState();
  const id = state.nextRequestId++;
  return new Promise<ArrayLike<number>>((resolve, reject) => {
    const timeout = setTimeout(() => {
      if (!state.pending.delete(id)) return;
      reject(new Error(`local inference worker timed out after ${WORKER_REQUEST_TIMEOUT_MS / 60_000} minutes`));
      failWorker(worker, new Error("local inference worker timed out"));
    }, WORKER_REQUEST_TIMEOUT_MS);
    timeout.unref?.();
    state.pending.set(id, { resolve, reject, timeout });
    worker.ref();
    try {
      worker.postMessage({ id, texts, task });
    } catch (error) {
      // The port can close between the spawn and the post (crash race); do
      // not leave a pending request or a ref'd worker behind.
      state.pending.delete(id);
      clearTimeout(timeout);
      if (state.pending.size === 0) worker.unref();
      reject(error instanceof Error ? error : new Error(String(error)));
    }
  });
}

function rowsFromWorkerPayload(vectors: ArrayLike<number>, textCount: number): number[][] {
  const expected = textCount * LOCAL_EMBEDDING_DIMENSIONS;
  if (vectors.length !== expected) {
    throw new Error(
      `local inference worker returned ${vectors.length} values; expected ${expected} (${textCount} × ${LOCAL_EMBEDDING_DIMENSIONS})`,
    );
  }
  const rows = new Array<number[]>(textCount);
  for (let index = 0; index < textCount; index++) {
    const row = new Array<number>(LOCAL_EMBEDDING_DIMENSIONS);
    for (let dimension = 0; dimension < LOCAL_EMBEDDING_DIMENSIONS; dimension++) {
      row[dimension] = Number(vectors[index * LOCAL_EMBEDDING_DIMENSIONS + dimension]);
    }
    rows[index] = row;
  }
  return rows;
}

async function embedWithWorker(texts: string[], task: LocalEmbeddingTask): Promise<number[][]> {
  const state = workerState();
  if (Date.now() < state.unavailableUntil) {
    throw new LocalInferenceWorkerUnavailableError("local inference worker failed recently");
  }
  // The model root is resolved on the main thread so a missing model still
  // throws the transient ModelNotReadyError and starts the download.
  const worker = state.worker ?? spawnWorker(requireLocalModelRoot());
  const vectors = await requestWorkerVectors(worker, texts, task);
  return rowsFromWorkerPayload(vectors, texts.length);
}

/**
 * Embed with the bundled local model. Inference runs in a worker thread so
 * ONNX never blocks the server event loop; if the worker is disabled, missing,
 * or crashes before serving the request, the call falls back to in-process
 * inference for this and subsequent calls (with a 60s retry cooldown after a
 * crash).
 */
export async function embedLocally(texts: string[], task: LocalEmbeddingTask): Promise<number[][]> {
  if (texts.length === 0) return [];
  if (!workerEnabled()) return embedLocallyInProcess(texts, task);
  const state = workerState();
  const run = state.queue.then(() => embedWithWorker(texts, task));
  state.queue = run.then(() => undefined, () => undefined);
  try {
    return await run;
  } catch (error) {
    if (error instanceof LocalInferenceWorkerUnavailableError) {
      return embedLocallyInProcess(texts, task);
    }
    throw error;
  }
}

/** @internal — test-only: terminate the worker and reset per-process state. */
export async function _stopLocalInferenceWorkerForTests(): Promise<void> {
  const state = workerState();
  const worker = state.worker;
  state.worker = null;
  state.queue = Promise.resolve();
  state.unavailableUntil = 0;
  state.missingFileLogged = false;
  const pending = [...state.pending.values()];
  state.pending.clear();
  for (const request of pending) {
    clearTimeout(request.timeout);
    request.reject(new Error("local inference worker stopped for tests"));
  }
  if (worker) await worker.terminate().catch(() => undefined);
}
