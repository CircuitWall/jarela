import { computeRms, createSilenceDetector, VOICE_TIMING, type SilenceEvent } from "./silence";

const SAMPLE_INTERVAL_MS = 100;

type AudioContextCtor = new () => AudioContext;

function audioContextCtor(): AudioContextCtor | null {
  if (typeof window === "undefined") return null;
  const scope = window as unknown as { AudioContext?: AudioContextCtor; webkitAudioContext?: AudioContextCtor };
  return scope.AudioContext ?? scope.webkitAudioContext ?? null;
}

export interface VoiceActivityHandlers {
  onPause(): void;
  onResume(): void;
  onEnd(): void;
  onNoSpeech(): void;
}

export interface VoiceActivityMonitor {
  stop(): void;
}

export interface VoiceActivityMonitorOptions {
  noSpeechMs?: number;
}

export function monitorVoiceActivity(stream: MediaStream, handlers: VoiceActivityHandlers, options: VoiceActivityMonitorOptions = {}): VoiceActivityMonitor | null {
  const Ctor = audioContextCtor();
  if (!Ctor) return null;

  let context: AudioContext;
  try { context = new Ctor(); } catch { return null; }

  let source: MediaStreamAudioSourceNode;
  let analyser: AnalyserNode;
  try {
    source = context.createMediaStreamSource(stream);
    analyser = context.createAnalyser();
    analyser.fftSize = 1024;
    source.connect(analyser);
  } catch {
    void context.close?.().catch(() => {});
    return null;
  }

  void context.resume?.().catch(() => {});

  const detector = createSilenceDetector(Date.now(), { noSpeechMs: options.noSpeechMs ?? VOICE_TIMING.noSpeechMs });
  const buffer = new Uint8Array(analyser.fftSize);
  let stopped = false;
  let timer: ReturnType<typeof setInterval> | undefined;

  function stop() {
    if (stopped) return;
    stopped = true;
    if (timer !== undefined) clearInterval(timer);
    try { source.disconnect(); } catch { /* already disconnected */ }
    try { analyser.disconnect(); } catch { /* already disconnected */ }
    void context.close?.().catch(() => {});
  }

  function dispatch(events: SilenceEvent[]) {
    for (const event of events) {
      if (event === "pause") handlers.onPause();
      else if (event === "resume") handlers.onResume();
      else if (event === "end" || event === "no-speech") {
        stop();
        if (event === "end") handlers.onEnd();
        else handlers.onNoSpeech();
        return;
      }
    }
  }

  timer = setInterval(() => {
    if (stopped) return;
    analyser.getByteTimeDomainData(buffer);
    dispatch(detector.sample(computeRms(buffer), Date.now()));
  }, SAMPLE_INTERVAL_MS);

  return { stop };
}
