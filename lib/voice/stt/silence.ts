export type SilencePhase = "waiting" | "speaking" | "paused" | "ended";

export type SilenceEvent = "speech-start" | "pause" | "resume" | "end" | "no-speech";

export interface SilenceDetectorOptions {
  pauseAfterMs?: number;
  endAfterMs?: number;
  noSpeechMs?: number;
  maxCaptureMs?: number;
  speechThreshold?: number;
  speechStartMs?: number;
}

export const VOICE_TIMING = Object.freeze({
  pauseAfterMs: 600,
  endAfterMs: 1_200,
  noSpeechMs: 10_000,
  maxCaptureMs: 120_000,
  speechThreshold: 0.02,
  speechStartMs: 200,
});

const DEFAULTS = VOICE_TIMING;

export interface SilenceDetector {
  readonly phase: SilencePhase;
  sample(rms: number, now: number): SilenceEvent[];
}

export function computeRms(bytes: Uint8Array | number[]): number {
  if (!bytes || bytes.length === 0) return 0;
  let sum = 0;
  for (let i = 0; i < bytes.length; i += 1) {
    const centered = (bytes[i] - 128) / 128;
    sum += centered * centered;
  }
  return Math.sqrt(sum / bytes.length);
}

export function createSilenceDetector(startedAt: number, options: SilenceDetectorOptions = {}): SilenceDetector {
  const pauseAfterMs = options.pauseAfterMs ?? DEFAULTS.pauseAfterMs;
  const endAfterMs = options.endAfterMs ?? DEFAULTS.endAfterMs;
  const noSpeechMs = options.noSpeechMs ?? DEFAULTS.noSpeechMs;
  const maxCaptureMs = options.maxCaptureMs ?? DEFAULTS.maxCaptureMs;
  const speechThreshold = options.speechThreshold ?? DEFAULTS.speechThreshold;
  const speechStartMs = options.speechStartMs ?? DEFAULTS.speechStartMs;

  let phase: SilencePhase = "waiting";
  let lastAt = startedAt;
  let lastVoiceAt = startedAt;
  let loudForMs = 0;

  function finish(reason: SilenceEvent): SilenceEvent[] {
    phase = "ended";
    return [reason];
  }

  return {
    get phase() { return phase; },
    sample(rms: number, now: number) {
      if (phase === "ended") return [];
      const at = Number.isFinite(now) ? now : lastAt;
      const dt = Math.max(0, at - lastAt);
      lastAt = at;
      const level = Number.isFinite(rms) ? rms : 0;

      if (at - startedAt >= maxCaptureMs) return finish(phase === "waiting" ? "no-speech" : "end");

      if (phase === "waiting") {
        if (level >= speechThreshold) {
          loudForMs += dt;
          if (loudForMs >= speechStartMs) {
            phase = "speaking";
            lastVoiceAt = at;
            return ["speech-start"];
          }
        } else {
          loudForMs = Math.max(0, loudForMs - dt);
        }
        if (at - startedAt >= noSpeechMs) return finish("no-speech");
        return [];
      }

      if (phase === "speaking") {
        if (level >= speechThreshold) {
          lastVoiceAt = at;
          return [];
        }
        const quietFor = at - lastVoiceAt;
        if (quietFor >= endAfterMs) return finish("end");
        if (pauseAfterMs > 0 && pauseAfterMs < endAfterMs && quietFor >= pauseAfterMs) {
          phase = "paused";
          return ["pause"];
        }
        return [];
      }

      if (level >= speechThreshold) {
        phase = "speaking";
        lastVoiceAt = at;
        return ["resume"];
      }
      if (at - lastVoiceAt >= endAfterMs) return finish("end");
      return [];
    },
  };
}
