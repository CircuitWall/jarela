import type { SttSession, SttStartOptions } from "./types";

interface SpeechResultLike {
  readonly isFinal: boolean;
  readonly length: number;
  [index: number]: { transcript: string };
}

interface SpeechResultEventLike {
  resultIndex: number;
  results: { readonly length: number; [index: number]: SpeechResultLike };
}

interface SpeechRecognitionLike {
  continuous: boolean;
  interimResults: boolean;
  lang: string;
  maxAlternatives: number;
  start(): void;
  stop(): void;
  abort(): void;
  onresult: ((event: SpeechResultEventLike) => void) | null;
  onerror: ((event: { error: string }) => void) | null;
  onend: (() => void) | null;
}

type SpeechRecognitionCtor = new () => SpeechRecognitionLike;

function recognitionCtor(): SpeechRecognitionCtor | null {
  if (typeof window === "undefined") return null;
  const scope = window as unknown as { SpeechRecognition?: SpeechRecognitionCtor; webkitSpeechRecognition?: SpeechRecognitionCtor };
  return scope.SpeechRecognition ?? scope.webkitSpeechRecognition ?? null;
}

function joinTranscript(acc: string, chunk: string): string {
  if (!acc) return chunk;
  if (!chunk) return acc;
  return /\s$/.test(acc) || /^\s/.test(chunk) ? acc + chunk : `${acc} ${chunk}`;
}

function joinFinals(finals: readonly (string | undefined)[]): string {
  let text = "";
  for (const final of finals) if (final) text = joinTranscript(text, final);
  return text;
}

const BLOCKED_MESSAGE = "Speech recognition is blocked. Allow microphone access for this site, then try again.";
const SPEECH_ERRORS = new Map([
  ["not-allowed", BLOCKED_MESSAGE],
  ["service-not-allowed", BLOCKED_MESSAGE],
  ["audio-capture", "No microphone was found for speech recognition."],
  ["network", "Browser speech recognition needs a network connection in this browser."],
  ["language-not-supported", "This browser does not support the selected speech language."],
]);

function describeSpeechError(code: string): string {
  return SPEECH_ERRORS.get(code) ?? `Speech recognition failed (${code}).`;
}

export function startBrowserStt({ lang, onPartial, onEnd }: SttStartOptions = {}): SttSession {
  const Ctor = recognitionCtor();
  if (!Ctor) throw new Error("This browser has no built-in speech recognition. Choose Whisper, Gemini, or OpenRouter in the agent's voice settings.");

  const recognition = new Ctor();
  recognition.continuous = true;
  recognition.interimResults = true;
  recognition.maxAlternatives = 1;
  recognition.lang = lang || (typeof navigator !== "undefined" ? navigator.language : "en-US");

  let finalText = "";
  let committedText = "";
  let segmentKey: unknown = null;
  let segmentFinals: (string | undefined)[] = [];
  let lastFinalText = "";
  let failure: string | null = null;
  let settled = false;
  let stopRequested = false;
  let resolveDone: (text: string) => void = () => {};
  let fallbackTimer: ReturnType<typeof setTimeout> | undefined;

  const done = new Promise<string>((resolve) => { resolveDone = resolve; });

  function settle() {
    if (settled) return;
    settled = true;
    if (fallbackTimer) clearTimeout(fallbackTimer);
    const text = finalText.trim();
    resolveDone(text);
    if (!stopRequested) {
      try { onEnd?.({ text, error: failure }); } catch { /* a listener failure must not break the session */ }
    }
  }

  function abortQuietly() {
    try { recognition.abort(); } catch { /* already stopped */ }
  }

  recognition.onresult = (event) => {
    const first = event.results.length > 0 ? event.results[0] : null;
    const restarted = first !== null && segmentKey !== null && first !== segmentKey;
    if (restarted) {
      committedText = joinTranscript(committedText, joinFinals(segmentFinals));
      segmentFinals = [];
    }
    if (first !== null) segmentKey = first;

    let interim = "";
    for (let i = 0; i < event.results.length; i += 1) {
      const result = event.results[i];
      const text = result[0]?.transcript ?? "";
      if (!text) continue;
      if (!result.isFinal) {
        interim = joinTranscript(interim, text);
        continue;
      }
      if (restarted && i === 0 && text.trim() === lastFinalText.trim()) continue;
      segmentFinals[i] = text;
      lastFinalText = text;
    }
    finalText = joinTranscript(committedText, joinFinals(segmentFinals));
    const combined = joinTranscript(finalText, interim).trim();
    if (combined) onPartial?.(combined);
  };
  recognition.onerror = (event) => {
    if (event.error !== "no-speech") failure = describeSpeechError(event.error);
    abortQuietly();
    settle();
  };
  recognition.onend = settle;

  try {
    recognition.start();
  } catch (error) {
    recognition.onend = null;
    recognition.onerror = null;
    throw error instanceof Error ? error : new Error("Speech recognition could not start");
  }

  return {
    engine: "browser",
    async stop() {
      stopRequested = true;
      if (!settled) {
        try { recognition.stop(); } catch { /* already stopped */ }
        fallbackTimer = setTimeout(() => { abortQuietly(); settle(); }, 4_000);
      }
      await done;
      if (failure) throw new Error(failure);
      return finalText.trim();
    },
    cancel() {
      stopRequested = true;
      abortQuietly();
      settle();
    },
  };
}
