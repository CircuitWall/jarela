// ADR-0123. GET: local Whisper readiness. POST: start (or retry) the background model download.
import { NextResponse } from "next/server";
import { noStoreJson } from "@/lib/api/responses";
import { isRuntimePackageInstalled } from "@/lib/dependencies/runtime-package";
import { WHISPER_DOWNLOAD_ENV, getWhisperModelStatus, startWhisperModelDownload } from "@/lib/voice/whisper-model";

const RUNTIME_PACKAGE = "@huggingface/transformers";

function statusBody() {
  return {
    engine: "whisper" as const,
    model: getWhisperModelStatus(),
    runtime_installed: isRuntimePackageInstalled(RUNTIME_PACKAGE),
    runtime_package: RUNTIME_PACKAGE,
    download_disabled: process.env[WHISPER_DOWNLOAD_ENV] === "0",
  };
}

export function GET() {
  return noStoreJson(statusBody());
}

export function POST() {
  if (getWhisperModelStatus().state !== "ready") {
    // A failure surfaces through the next GET.
    startWhisperModelDownload({ force: true }).catch(() => {});
  }
  return NextResponse.json(statusBody(), { status: 202, headers: { "Cache-Control": "no-store" } });
}
