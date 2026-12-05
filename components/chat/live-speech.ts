// Speaks a streaming reply slice by slice from its first complete sentence; one slice at a
// time, so a long reply never queues a minute of audio ahead.
import { parseVoiceDirectives } from "@/lib/voice/tone";
import { isBrowserTtsAvailable, speakWithBrowser } from "@/lib/voice/tts/browser";
import type { ReplyTtsEngine } from "@/lib/voice/tts/engine";
import { cleanSpeechChunk } from "@/lib/voice/tts/text";
import { errorMessage } from "@/lib/utils/error";

const RETRY_DELAY_MS = 150;

export interface LiveSpeechHandlers {
  /** The first slice actually produced audio. */
  onStart(): void;
  /** A slice was handed to the engine; this, not `start` (~100 ms later), claims the turn. */
  onDispatch?(): void;
  /** Every queued slice finished and no more are coming. */
  onDrain(): void;
  onError(message: string): void;
}

export interface LiveSpeechQueue {
  push(text: string): void;
  finish(): void;
  cancel(): void;
}

interface Clip {
  text: string;
  style: string | null;
  audio: Promise<string> | null;
}

interface LiveSpeechOptions {
  engine: ReplyTtsEngine;
  agentId: string | null;
  /** Device voice key for the browser engine; empty = device default. */
  browserVoice?: string | null;
  handlers: LiveSpeechHandlers;
}

function synthesize(agentId: string, text: string, style: string | null): Promise<string> {
  return fetch("/api/v1/voice/tts", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ agent_id: agentId, text, ...(style ? { style } : {}) }),
  }).then(async (res) => {
    if (!res.ok) {
      const body = await res.json().catch(() => ({} as { error?: string }));
      throw new Error(body.error ?? `HTTP ${res.status}`);
    }
    return URL.createObjectURL(await res.blob());
  });
}

/** Releases audio already synthesized for clips that will never be played. */
function releaseClips(clips: Clip[]): void {
  for (const clip of clips) {
    void clip.audio?.then(
      (url) => URL.revokeObjectURL(url),
      () => { /* the request failed; nothing to release */ },
    );
  }
}

/** Null when nothing can synthesize (no browser voices and no server-backed agent). */
export function createLiveSpeechQueue({ engine, agentId, browserVoice, handlers }: LiveSpeechOptions): LiveSpeechQueue | null {
  const useBrowser = engine === "browser" && isBrowserTtsAvailable();
  if (!useBrowser && !agentId) return null;
  const speechAgentId = agentId ?? "";

  const queue: Clip[] = [];
  let busy = false;
  let finished = false;
  let drained = false;
  let started = false;
  let cancelled = false;
  let stopActive: (() => void) | null = null;
  // Only the first slice may replace a speaking clip (BrowserSpeechOptions.replace).
  let firstClip = true;

  function markStarted(): void {
    if (started || cancelled) return;
    started = true;
    handlers.onStart();
  }

  function attemptBrowser(clip: Clip, replace: boolean): Promise<void> {
    return new Promise((resolve, reject) => {
      const session = speakWithBrowser(clip.text, {
        onStart: markStarted,
        onEnd: () => resolve(),
        onError: (message) => reject(new Error(message)),
      }, { replace, voice: browserVoice, style: clip.style });
      if (!session) {
        reject(new Error("this browser cannot synthesize speech"));
        return;
      }
      stopActive = () => {
        session.cancel();
        resolve();
      };
    });
  }

  async function playBrowser(clip: Clip): Promise<void> {
    const replace = firstClip;
    firstClip = false;
    try {
      await attemptBrowser(clip, replace);
      return;
    } catch {
      if (cancelled) return;
      // Chromium sometimes drops the clip after a cancel(); one retry on an idle synth recovers it.
      await new Promise((resolve) => setTimeout(resolve, RETRY_DELAY_MS));
      if (cancelled) return;
      await attemptBrowser(clip, false);
    }
  }

  // Gemini and OpenRouter both speak through the server route.
  async function playServer(clip: Clip): Promise<void> {
    if (!clip.audio) throw new Error("no audio for this slice");
    const url = await clip.audio;
    if (cancelled) {
      URL.revokeObjectURL(url);
      return;
    }
    await new Promise<void>((resolve, reject) => {
      const audio = new Audio(url);
      const release = () => {
        URL.revokeObjectURL(url);
        stopActive = null;
      };
      audio.onended = () => {
        release();
        resolve();
      };
      audio.onerror = () => {
        release();
        reject(new Error("playback failed"));
      };
      stopActive = () => {
        try { audio.pause(); } catch { /* already gone */ }
        release();
        resolve();
      };
      void audio.play().then(markStarted, (err) => {
        release();
        reject(err);
      });
    });
  }

  function pump(): void {
    if (busy || cancelled) return;
    if (queue.length === 0) {
      if (finished && !drained) {
        drained = true;
        handlers.onDrain();
      }
      return;
    }
    const clip = queue.shift()!;
    busy = true;
    handlers.onDispatch?.();
    const played = useBrowser ? playBrowser(clip) : playServer(clip);
    void played.then(
      () => {
        busy = false;
        stopActive = null;
        pump();
      },
      (err) => {
        busy = false;
        stopActive = null;
        if (cancelled) return;
        handlers.onError(errorMessage(err));
      },
    );
  }

  return {
    push(text) {
      if (cancelled) return;
      const { text: directed, style } = parseVoiceDirectives(text);
      // Text may arrive straight from a stream without the splitter's cleanup.
      const speakable = cleanSpeechChunk(directed);
      if (!speakable) return;
      // Request server audio immediately so the next slice is buffered in time.
      queue.push({
        text: speakable,
        style,
        audio: useBrowser ? null : synthesize(speechAgentId, speakable, style),
      });
      pump();
    },
    finish() {
      if (cancelled) return;
      finished = true;
      pump();
    },
    cancel() {
      cancelled = true;
      // Stop means silence now: drop unstarted slices and release their audio.
      releaseClips(queue.splice(0));
      stopActive?.();
      stopActive = null;
    },
  };
}
