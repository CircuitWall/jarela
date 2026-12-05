"use client";
// Reads a voice turn's reply aloud from its first complete sentence while it streams.
// The session lives outside React: the live block unmounts when the persisted message
// lands, and cancelling then would cut the last sentences off.
import { useEffect, useRef } from "react";
import type { AgentConfig } from "@/api/types";
import { pushErrorToast } from "@/lib/ui/error-report";
import { resolveReplyTtsEngine, type ReplyTtsEngine } from "@/lib/voice/tts/engine";
import { createStreamingSpeechSplitter, type StreamingSpeechSplitter } from "@/lib/voice/tts/stream";
import { consumeLiveSpeech, markLiveSpeechSpoken } from "./auto-speak";
import { createLiveSpeechQueue, type LiveSpeechQueue } from "./live-speech";
import {
  endVoiceConversation,
  notifyVoiceSpeechEnded,
  notifyVoiceSpeechFailed,
  notifyVoiceSpeechStarted,
} from "./voice-conversation";

// The live reply has no message id until finalize.
const LIVE_SPEECH_ID = "live-reply";

interface LiveSession {
  queue: LiveSpeechQueue;
  splitter: StreamingSpeechSplitter;
  /** Text already handed to the queue, used to detect a restarted reply. */
  seen: string;
  /** No more text will be fed; the queue may still be playing. */
  done: boolean;
  /** Audio actually started, so unmounting the view may stop it. */
  started: boolean;
  /** The user pressed Stop: this turn must not start reading again. */
  stopped: boolean;
}

let current: LiveSession | null = null;

/** Test seam: drops any session left over from a previous case. */
export function _resetLiveSpeech(): void {
  current?.queue.cancel();
  current = null;
}

function endWithError(error: string, agentId: string | null): void {
  endVoiceConversation();
  pushErrorToast({ title: "Could not read the reply aloud", error, context: { panel: "chat", action: "live_speech", agent_id: agentId } });
}

function startSession(engine: ReplyTtsEngine, agentId: string | null, browserVoice: string | null): LiveSession | null {
  let queue: LiveSpeechQueue | null = null;
  // A holder keeps TypeScript from narrowing the late-assigned session to null.
  const holder: { session: LiveSession | null } = { session: null };
  queue = createLiveSpeechQueue({
    engine,
    agentId,
    browserVoice,
    handlers: {
      // Claim the turn at dispatch: a short reply can finalize before the browser's `start`.
      onDispatch: () => markLiveSpeechSpoken(),
      onStart: () => {
        if (holder.session) holder.session.started = true;
        markLiveSpeechSpoken();
        notifyVoiceSpeechStarted(LIVE_SPEECH_ID, () => {
          // Stop silences the clip and keeps the rest of this turn from restarting a reader.
          if (holder.session) holder.session.stopped = true;
          queue?.cancel();
        });
      },
      onDrain: () => notifyVoiceSpeechEnded(LIVE_SPEECH_ID),
      onError: (message) => {
        notifyVoiceSpeechFailed(LIVE_SPEECH_ID);
        endWithError(message, agentId);
      },
    },
  });
  if (!queue) {
    // Nothing can synthesize: end the loop instead of waiting for audio that never arrives.
    endWithError("no speech engine is available for this agent", agentId);
    return null;
  }
  holder.session = { queue, splitter: createStreamingSpeechSplitter(), seen: "", done: false, started: false, stopped: false };
  return holder.session;
}

export function useLiveSpeech({ content, streaming, agentConfig }: {
  content: string | undefined;
  streaming: boolean;
  agentConfig: AgentConfig | null | undefined;
}): void {
  const streamingRef = useRef(streaming);
  streamingRef.current = streaming;
  const voiceEnabled = !!agentConfig?.voice_enabled;
  const ttsEngine = resolveReplyTtsEngine(agentConfig?.voice_stt_engine, agentConfig?.voice_tts_engine);
  const agentId = agentConfig?.id ?? null;
  const browserVoice = agentConfig?.voice_browser_voice ?? null;

  useEffect(() => {
    const text = content ?? "";
    // Consumed per turn, so a reply that never streams falls back to the finalize reader.
    if (voiceEnabled && consumeLiveSpeech()) {
      current?.queue.cancel();
      current = startSession(ttsEngine, agentId, browserVoice);
    }
    const session = current;
    if (!session || session.done) return;
    let active = session;

    // The live block may clear in the finalizing commit; read the tail first.
    if (!text) {
      if (!session.seen) return;
      for (const chunk of session.splitter.take(session.seen, { flush: true })) session.queue.push(chunk);
    } else if (text.startsWith(session.seen)) {
      for (const chunk of session.splitter.take(text, { flush: !streaming })) session.queue.push(chunk);
      session.seen = text;
    } else {
      // A steer or retry replaced the text: restart the reader, unless the user pressed Stop.
      if (session.stopped) {
        current = null;
        return;
      }
      session.queue.cancel();
      const restarted = startSession(ttsEngine, agentId, browserVoice);
      current = restarted;
      if (!restarted) return;
      for (const chunk of restarted.splitter.take(text, { flush: !streaming })) restarted.queue.push(chunk);
      restarted.seen = text;
      active = restarted;
    }
    if (!streaming) {
      active.done = true;
      active.queue.finish();
    }
  }, [content, streaming, voiceEnabled, ttsEngine, agentId, browserVoice]);

  // Leaving mid-run stops a clip that is actually speaking; StrictMode's dev cleanup must
  // not discard a reader that has not spoken yet.
  useEffect(() => () => {
    if (current?.started && streamingRef.current) _resetLiveSpeech();
  }, []);
}
