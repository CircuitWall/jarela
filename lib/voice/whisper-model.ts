import { getDataDir } from "@/lib/db/data-dir";
import { ModelNotReadyError, createModelInstaller, type ModelState, type ModelStatus } from "@/lib/assets/model-installer";
import {
  WHISPER_MODEL_FILES,
  WHISPER_MODEL_TOTAL_BYTES,
  ensureWhisperModelAssets,
  whisperModelDir,
} from "./whisper-model-assets.mjs";

const DOWNLOAD_TIMEOUT_MS = 10 * 60_000;
export const WHISPER_DOWNLOAD_ENV = "JARELA_WHISPER_DOWNLOAD";

export type WhisperModelState = ModelState;
export type WhisperModelStatus = ModelStatus;
export { ModelNotReadyError as WhisperModelNotReadyError };

const installer = createModelInstaller({
  label: "Whisper model",
  resolveDataDir: getDataDir,
  dataSubdir: "models/whisper",
  bundledSubdir: ".jarela-assets/whisper",
  files: WHISPER_MODEL_FILES,
  totalBytes: WHISPER_MODEL_TOTAL_BYTES,
  modelDir: whisperModelDir,
  disabledEnv: WHISPER_DOWNLOAD_ENV,
  stateKey: "__jarelaWhisperModelDownload",
  ensure: ensureWhisperModelAssets,
  timeoutMs: DOWNLOAD_TIMEOUT_MS,
  logTag: "[voice]",
  downloadingMessage: "the Whisper model is downloading; voice input resumes when it finishes",
  failedMessage: (error) => `Whisper model download failed: ${error}`,
  disabledMessage: (env) =>
    `the Whisper model is not installed and ${env}=0 disables downloading it; use an offline bundle, or the Gemini or OpenRouter engine`,
});

export function downloadedWhisperRoot(): string {
  return installer.downloadedRoot();
}

export function getWhisperModelStatus(): WhisperModelStatus {
  return installer.getStatus();
}

export function startWhisperModelDownload({ force = false } = {}): Promise<string> {
  return installer.startDownload({ force });
}

export function requireWhisperModelRoot(): string {
  return installer.requireRoot();
}
