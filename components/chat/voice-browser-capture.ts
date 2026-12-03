// Browser-engine hands-free capture (Web Speech API). Silence is transcript inactivity: each
// partial re-arms a short pause timer and a longer end timer that sends the turn.
import { startBrowserStt } from "@/lib/voice/stt/browser";
import { VOICE_TIMING } from "@/lib/voice/stt/silence";
import { errorMessage } from "@/lib/utils/error";
import type { CaptureControls, CaptureOptions } from "./voice-capture-types";

export interface BrowserCaptureHandlers {
  onRecording(recording: boolean): void;
  onPaused(paused: boolean): void;
  onPartial(text: string): void;
  onTranscript(text: string): void;
  onError(message: string): void;
}

export function startBrowserCapture(handlers: BrowserCaptureHandlers, options: CaptureOptions = {}): CaptureControls {
  let session: ReturnType<typeof startBrowserStt> | null = null;
  let settled = false;
  let timers: Array<ReturnType<typeof setTimeout>> = [];

  function clearTimers() {
    for (const timer of timers) clearTimeout(timer);
    timers = [];
  }

  function arm(withSpeech: boolean) {
    clearTimers();
    timers = withSpeech
      ? [setTimeout(() => handlers.onPaused(true), VOICE_TIMING.pauseAfterMs), setTimeout(finish, VOICE_TIMING.endAfterMs)]
      : [setTimeout(() => cancel("No speech was detected."), options.noSpeechMs ?? VOICE_TIMING.noSpeechMs)];
  }

  /** Settles once: clears timers and detaches the session; false when already settled. */
  function settle(): ReturnType<typeof startBrowserStt> | null | false {
    if (settled) return false;
    settled = true;
    clearTimers();
    const active = session;
    session = null;
    return active;
  }

  function stopUi() {
    handlers.onRecording(false);
    handlers.onPaused(false);
  }

  function finish() {
    const active = settle();
    if (active === false) return;
    stopUi();
    if (!active) return;
    void active.stop().then(
      (text) => handlers.onTranscript(text),
      (err) => handlers.onError(errorMessage(err)),
    );
  }

  function cancel(message?: string) {
    const active = settle();
    if (active === false) return;
    active?.cancel();
    stopUi();
    handlers.onPartial("");
    if (message) handlers.onError(message);
  }

  try {
    session = startBrowserStt({
      onPartial: (text) => {
        handlers.onPartial(text);
        if (!text.trim()) return;
        handlers.onPaused(false);
        arm(true);
      },
      onEnd: ({ text, error }) => {
        if (settle() === false) return;
        stopUi();
        handlers.onPartial("");
        if (error) handlers.onError(error);
        else handlers.onTranscript(text);
      },
    });
    handlers.onRecording(true);
    arm(false);
  } catch (err) {
    settled = true;
    handlers.onError(errorMessage(err));
  }

  return { finish, cancel };
}
