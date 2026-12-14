import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Worker } from "node:worker_threads";
import { LOCAL_EMBEDDING_DIMENSIONS, LOCAL_EMBEDDING_MODEL_ID } from "./constants";
import { requireLocalModelRoot } from "./local-model";
import { RuntimePackageUnavailableError, requireRuntimePackage } from "@/lib/dependencies/runtime-package";
import { withBlockingWorkAsync } from "@/lib/diagnostics/event-loop";
import { getPackagesDir } from "@/lib/tools/packages/packages-dir";
import { errorMessage } from "@/lib/utils/error";
import {
  createFeatureExtractor, embedTextsInWorker, splitIntoTokenWindows as splitTokenWindows,
} from "./local-inference-worker.mjs";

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
// ADR-0153: measured 7.3 chunks/s, so 32 texts take about 4 s and the per-request timeout
// detects a stalled worker instead of a large document.
const WORKER_REQUEST_MAX_TEXTS = 32;
let requestTimeoutMs = WORKER_REQUEST_TIMEOUT_MS;
// A crashed worker (bad install, OOM, unloadable module) must not respawn on
// every embedding call; back off briefly, then let the next call try again.
const WORKER_FAILURE_COOLDOWN_MS = 60_000;
const LOG_TAG = "[embeddings]";
const STOPPED_MESSAGE = "local inference worker stopped";

export type LocalEmbeddingTask = "query" | "passage";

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
  /** Detached workers that were asked to stop and have not exited yet. */
  retiring: Map<Worker, Promise<void>>;
  unavailableUntil: number;
  missingFileLogged: boolean;
}

const localGlobals = globalThis as typeof globalThis & {
  __jarelaLocalEmbeddingPipeline?: Promise<unknown>;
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
      retiring: new Map(),
      unavailableUntil: 0,
      missingFileLogged: false,
    };
  }
  return localGlobals.__jarelaLocalInferenceWorker;
}

function getFeatureExtractor(): Promise<unknown> {
  if (localGlobals.__jarelaLocalEmbeddingPipeline) return localGlobals.__jarelaLocalEmbeddingPipeline;
  // Throws (and starts the download) until the model is installed; resolve
  // it before caching so a missing model is not memoised as a failure.
  const modelRoot = requireLocalModelRoot();
  // Resolved from the packages dir at call time (ADR-0122): the inference
  // runtime is an on-demand install, not a build-time dependency.
  const loading = (async () => createFeatureExtractor(
    requireRuntimePackage(WORKER_PACKAGE_NAME, WORKER_CAPABILITY),
    modelRoot,
    LOCAL_EMBEDDING_MODEL_ID,
  ))();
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
  return splitTokenWindows(tokenIds, windowSize, overlap);
}

const WINDOW_OPTIONS = {
  dimensions: LOCAL_EMBEDDING_DIMENSIONS,
  maxContentTokens: MAX_CONTENT_TOKENS,
  overlap: TOKEN_WINDOW_OVERLAP,
  batchSize: INFERENCE_BATCH_SIZE,
};

/**
 * Main-thread inference. This is the fallback used when the inference worker
 * is disabled, missing, or fails to start. It shares the worker's windowing
 * and averaging and adds the measured batch size and the yields that bound
 * each blocking region. Tests set JARELA_LOCAL_EMBEDDING_WORKER=0 to exercise
 * it directly.
 */
export async function embedLocallyInProcess(texts: string[], task: LocalEmbeddingTask): Promise<number[][]> {
  if (texts.length === 0) return [];
  const extractor = await getFeatureExtractor();
  let prepareYieldAt = Date.now();
  return embedTextsInWorker(extractor, texts, task, WINDOW_OPTIONS, {
    afterPrepare: (textIndex) => {
      if ((textIndex + 1) % PREPARE_YIELD_TEXTS !== 0 && Date.now() - prepareYieldAt < PREPARE_YIELD_MS) return undefined;
      prepareYieldAt = Date.now();
      return new Promise<void>((resolve) => setTimeout(resolve, 0));
    },
    infer: (run) => withBlockingWorkAsync("embeddings:local-inference", run),
    // Let timers, HTTP handlers, and streams run between inference batches
    // instead of chaining every batch into one long blocking region. Harmless
    // after the final batch.
    afterBatch: () => new Promise<void>((resolve) => setImmediate(resolve)),
  });
}

function workerEnabled(): boolean {
  return process.env[WORKER_ENABLED_ENV] !== "0";
}

function moduleRelativeWorkerPath(): string | null {
  // Do not construct `new URL(...)` here: a Next.js server bundle can shadow
  // the global URL with a class from another realm, and Node's fileURLToPath
  // rejects it with "Received an instance of URL". import.meta.url is
  // already a file URL string in the bundle.
  try {
    return join(dirname(fileURLToPath(import.meta.url)), "local-inference-worker.mjs");
  } catch {
    return null;
  }
}

function resolveWorkerPath(): string | null {
  const candidates = [
    process.env[WORKER_PATH_ENV],
    join(process.cwd(), "lib", "embeddings", "local-inference-worker.mjs"),
    join(process.cwd(), ".next", "standalone", "lib", "embeddings", "local-inference-worker.mjs"),
  ];
  for (const candidate of candidates) {
    if (candidate && existsSync(candidate)) return candidate;
  }
  const modulePath = moduleRelativeWorkerPath();
  return modulePath && existsSync(modulePath) ? modulePath : null;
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
        ...WINDOW_OPTIONS,
        packageName: WORKER_PACKAGE_NAME,
      },
    });
  } catch (error) {
    state.unavailableUntil = Date.now() + WORKER_FAILURE_COOLDOWN_MS;
    console.warn(`${LOG_TAG} could not start the local inference worker; using in-process local embeddings (${errorMessage(error)})`);
    throw new LocalInferenceWorkerUnavailableError(`local inference worker could not start: ${errorMessage(error)}`);
  }

  state.worker = worker;
  worker.unref();
  worker.on("message", (message: WorkerResponse) => handleWorkerMessage(worker, message));
  worker.on("error", (error) => failWorker(worker, error instanceof Error ? error : new Error(String(error))));
  worker.on("exit", (code) => failWorker(worker, new Error(`local inference worker exited (code ${code})`)));
  return worker;
}

function rejectPending(state: LocalInferenceWorkerState, makeError: () => Error): void {
  const pending = [...state.pending.values()];
  state.pending.clear();
  for (const request of pending) {
    clearTimeout(request.timeout);
    request.reject(makeError());
  }
}

function failWorker(worker: Worker, error: Error): void {
  const state = workerState();
  if (state.worker !== worker) return;
  state.worker = null;
  state.unavailableUntil = Date.now() + WORKER_FAILURE_COOLDOWN_MS;
  rejectPending(state, () => new LocalInferenceWorkerUnavailableError(`local inference worker failed: ${error.message}`));
  worker.removeAllListeners("message");
}

/**
 * Detach a worker that may still be inside a native ONNX call and let it exit
 * by itself. Never `worker.terminate()` a busy worker: onnxruntime-node throws
 * a C++ `Napi::Error` from inside its own catch handler once the isolate is
 * terminating, which aborts the whole server process (SIGABRT) and forces a
 * restart that re-locks a PIN-wrapped master key. The worker finishes the batch
 * in flight, skips the rest, and closes its port (see local-inference-worker.mjs).
 * Resolves when the thread has exited.
 */
function retireWorker(worker: Worker): Promise<void> {
  const state = workerState();
  const existing = state.retiring.get(worker);
  if (existing) return existing;
  worker.unref();
  const exited = new Promise<void>((resolve) => {
    worker.once("exit", () => {
      state.retiring.delete(worker);
      resolve();
    });
  });
  state.retiring.set(worker, exited);
  try {
    worker.postMessage({ type: "stop" });
  } catch {
    // The port already closed; the exit event follows.
  }
  return exited;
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

/** Drops a pending request; an idle worker stops holding the process open. */
function releaseRequest(state: LocalInferenceWorkerState, worker: Worker, id: number, timeout: NodeJS.Timeout): void {
  state.pending.delete(id);
  clearTimeout(timeout);
  if (state.pending.size === 0) worker.unref();
}

function handleWorkerMessage(worker: Worker, message: WorkerResponse): void {
  const state = workerState();
  if (state.worker !== worker || typeof message?.id !== "number") return;
  const pending = state.pending.get(message.id);
  if (!pending) return;
  releaseRequest(state, worker, message.id, pending.timeout);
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
      reject(new Error(`local inference worker timed out after ${requestTimeoutMs / 60_000} minutes`));
      failWorker(worker, new Error("local inference worker timed out"));
      void retireWorker(worker);
    }, requestTimeoutMs);
    timeout.unref?.();
    state.pending.set(id, { resolve, reject, timeout });
    worker.ref();
    try {
      worker.postMessage({ id, texts, task });
    } catch (error) {
      // The port can close between the spawn and the post (crash race); do
      // not leave a pending request or a ref'd worker behind.
      releaseRequest(state, worker, id, timeout);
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
  return Array.from({ length: textCount }, (_, index) => Array.from(
    { length: LOCAL_EMBEDDING_DIMENSIONS },
    (_, dimension) => Number(vectors[index * LOCAL_EMBEDDING_DIMENSIONS + dimension]),
  ));
}

async function embedWithWorker(texts: string[], task: LocalEmbeddingTask): Promise<number[][]> {
  const state = workerState();
  if (Date.now() < state.unavailableUntil) {
    throw new LocalInferenceWorkerUnavailableError("local inference worker failed recently");
  }
  // A retired worker still holds the model and its inference threads; do not
  // load a second copy beside it. The caller falls back to in-process inference.
  if (!state.worker && state.retiring.size > 0) {
    throw new LocalInferenceWorkerUnavailableError("a previous local inference worker is still stopping");
  }
  // The model root is resolved on the main thread so a missing model still
  // throws the transient ModelNotReadyError and starts the download.
  const rows: number[][] = [];
  for (let start = 0; start < texts.length; start += WORKER_REQUEST_MAX_TEXTS) {
    const slice = texts.slice(start, start + WORKER_REQUEST_MAX_TEXTS);
    const worker = state.worker ?? spawnWorker(requireLocalModelRoot());
    rows.push(...rowsFromWorkerPayload(await requestWorkerVectors(worker, slice, task), slice.length));
  }
  return rows;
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

/**
 * Stop the inference worker without terminating it: pending requests fail, the
 * worker finishes the batch in flight and exits. Resolves once every worker
 * this module started has exited. Called from the server shutdown sequence so
 * `process.exit()` never tears a thread down in the middle of a native call.
 */
export async function stopLocalInferenceWorker(): Promise<void> {
  const state = workerState();
  const worker = state.worker;
  state.worker = null;
  rejectPending(state, () => new Error(STOPPED_MESSAGE));
  if (worker) {
    worker.removeAllListeners("message");
    void retireWorker(worker);
  }
  await Promise.all(state.retiring.values());
}

/** @internal — test-only: shorten the request timeout (null restores the default). */
export function _setRequestTimeoutForTests(ms: number | null): void {
  requestTimeoutMs = ms ?? WORKER_REQUEST_TIMEOUT_MS;
}

/** @internal — test-only: stop the worker and reset per-process state. */
export async function _stopLocalInferenceWorkerForTests(): Promise<void> {
  const state = workerState();
  state.queue = Promise.resolve();
  state.unavailableUntil = 0;
  state.missingFileLogged = false;
  await stopLocalInferenceWorker();
}
