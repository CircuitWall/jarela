import { resolveBrowserVoice } from "./browser-voice";
import { browserProsody } from "./prosody";

const START_TIMEOUT_MS = 2_000;

export interface BrowserSpeechHandlers {
  onStart?: () => void;
  onEnd?: () => void;
  onError?: (error: string) => void;
}

export interface BrowserSpeechSession {
  pause(): void;
  resume(): void;
  cancel(): void;
}

export interface BrowserSpeechOptions {
  replace?: boolean;
  voice?: string | null;
  style?: string | null;
}

export function isBrowserTtsAvailable(): boolean {
  if (typeof window === "undefined") return false;
  return typeof window.speechSynthesis?.speak === "function"
    && typeof window.SpeechSynthesisUtterance === "function";
}

export function unlockBrowserSpeech(): void {
  if (!isBrowserTtsAvailable()) return;
  const synth = window.speechSynthesis;
  try {
    if (synth.paused) synth.resume();
    const primer = new window.SpeechSynthesisUtterance("");
    primer.volume = 0;
    synth.speak(primer);
  } catch { /* priming is best effort */ }
}

export function speakWithBrowser(text: string, handlers: BrowserSpeechHandlers = {}, options: BrowserSpeechOptions = {}): BrowserSpeechSession | null {
  if (!isBrowserTtsAvailable()) return null;
  const synth = window.speechSynthesis;
  const utterance = new window.SpeechSynthesisUtterance(text);
  const selected = resolveBrowserVoice(options.voice);
  if (selected) utterance.voice = selected;
  utterance.lang = (selected?.lang || "").trim() || document.documentElement?.lang || navigator.language || "en-US";
  Object.assign(utterance, browserProsody(options.style));

  let started = false;
  let settled = false;
  let cancelled = false;

  const startTimer = setTimeout(() => {
    if (settled || started) return;
    if (synth.speaking || synth.pending) {
      started = true;
      handlers.onStart?.();
      return;
    }
    settled = true;
    cancelled = true;
    try { synth.cancel(); } catch { /* not speaking */ }
    handlers.onError?.("the browser did not start speech synthesis — check the system voice output, or switch the speech engine to Gemini or OpenRouter");
  }, START_TIMEOUT_MS);

  const clearStart = () => clearTimeout(startTimer);

  utterance.onstart = () => {
    if (settled) return;
    started = true;
    clearStart();
    handlers.onStart?.();
  };
  utterance.onend = () => {
    clearStart();
    if (settled) return;
    settled = true;
    if (!cancelled) handlers.onEnd?.();
  };
  utterance.onerror = (event) => {
    clearStart();
    if (settled) return;
    settled = true;
    if (event.error === "interrupted" || event.error === "canceled") {
      handlers.onEnd?.();
      return;
    }
    handlers.onError?.(event.error || "playback failed");
  };

  if (options.replace !== false) {
    try { if (synth.speaking || synth.pending || synth.paused) synth.cancel(); } catch { /* not speaking */ }
  }
  try {
    if (synth.paused) synth.resume();
    synth.speak(utterance);
  } catch {
    clearStart();
    settled = true;
    return null;
  }

  return {
    pause() { try { synth.pause(); } catch { /* unsupported */ } },
    resume() { try { synth.resume(); } catch { /* unsupported */ } },
    cancel() {
      cancelled = true;
      settled = true;
      clearStart();
      try { synth.cancel(); } catch { /* not speaking */ }
    },
  };
}
