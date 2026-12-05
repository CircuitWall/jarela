import { writeWavHeader } from "../wav";
import { WHISPER_SAMPLE_RATE } from "./types";

type OfflineCtor = new (channels: number, length: number, sampleRate: number) => OfflineAudioContext;

function offlineCtor(): OfflineCtor | null {
  if (typeof window === "undefined") return null;
  const scope = window as unknown as { OfflineAudioContext?: OfflineCtor; webkitOfflineAudioContext?: OfflineCtor };
  return scope.OfflineAudioContext ?? scope.webkitOfflineAudioContext ?? null;
}

export function encodeWav(samples: Float32Array, sampleRate: number): Blob {
  const bytes = new ArrayBuffer(44 + samples.length * 2);
  const view = new DataView(bytes);
  writeWavHeader(view, samples.length * 2, sampleRate);
  for (let i = 0; i < samples.length; i += 1) {
    const clamped = Math.max(-1, Math.min(1, samples[i]));
    view.setInt16(44 + i * 2, clamped < 0 ? clamped * 0x8000 : clamped * 0x7fff, true);
  }
  return new Blob([bytes], { type: "audio/wav" });
}

export async function blobToWhisperWav(blob: Blob): Promise<Blob> {
  const Ctor = offlineCtor();
  if (!Ctor) throw new Error("This browser cannot decode the recording locally. Choose the Gemini or OpenRouter engine in the agent's voice settings.");
  const context = new Ctor(1, 1, WHISPER_SAMPLE_RATE);
  let decoded: AudioBuffer;
  try { decoded = await context.decodeAudioData(await blob.arrayBuffer()); } catch {
    throw new Error("Could not decode the recording for local transcription. Choose the Gemini or OpenRouter engine in the agent's voice settings.");
  }
  const channels = decoded.numberOfChannels;
  const length = decoded.length;
  const samples = new Float32Array(length);
  for (let channel = 0; channel < channels; channel += 1) {
    const data = decoded.getChannelData(channel);
    for (let i = 0; i < length; i += 1) samples[i] += data[i] / channels;
  }
  return encodeWav(samples, decoded.sampleRate);
}
