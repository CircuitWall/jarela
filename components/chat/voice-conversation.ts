// Shared state machine between bubble TTS and composer capture:
// auto-spoken reply -> speaking; end or Stop -> listen; composer captures; 5 s silence -> end.
// Only auto-speak registers here; a manual Play must not turn on the microphone.
export type VoiceConversationEvent =
  | { type: "state"; active: boolean; speaking: boolean }
  | { type: "listen" }
  | { type: "end" };

type Listener = (event: VoiceConversationEvent) => boolean | void;

let active = false;
let speakingMessageId: string | null = null;
let stopSpeech: (() => void) | null = null;
let pendingListen = false;
const listeners = new Set<Listener>();

/** A broken listener or a vanished clip must not stop the loop. */
function safeCall<T>(fn: () => T): T | undefined {
  try {
    return fn();
  } catch {
    return undefined;
  }
}

function emit(event: VoiceConversationEvent): void {
  for (const listener of listeners) safeCall(() => listener(event));
}

function stateEvent(): VoiceConversationEvent {
  return { type: "state", active, speaking: speakingMessageId !== null };
}

export function getVoiceConversationState(): { active: boolean; speaking: boolean } {
  return { active, speaking: speakingMessageId !== null };
}

export function subscribeVoiceConversation(listener: Listener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** Registers the clip that is currently being read aloud. */
export function notifyVoiceSpeechStarted(messageId: string, stop: () => void): void {
  active = true;
  speakingMessageId = messageId;
  stopSpeech = stop;
  emit(stateEvent());
}

/** Natural end of the clip: begin listening for the next turn. */
export function notifyVoiceSpeechEnded(messageId: string): void {
  if (speakingMessageId !== messageId) return;
  speakingMessageId = null;
  stopSpeech = null;
  emit(stateEvent());
  requestVoiceListen();
}

/** A failed clip ends the loop rather than leaving the mic waiting forever. */
export function notifyVoiceSpeechFailed(messageId: string): void {
  if (speakingMessageId !== messageId) return;
  endVoiceConversation();
}

/** Stop reading and immediately listen for the next turn. */
export function stopVoiceSpeech(): boolean {
  if (!stopSpeech) return false;
  const stop = stopSpeech;
  stopSpeech = null;
  speakingMessageId = null;
  emit(stateEvent());
  safeCall(stop);
  requestVoiceListen();
  return true;
}

export function requestVoiceListen(): void {
  if (!active) return;
  pendingListen = true;
  for (const listener of listeners) {
    if (safeCall(() => listener({ type: "listen" })) === true) {
      pendingListen = false;
      return;
    }
  }
}

/** True exactly once for a listen request that arrived before the composer subscribed. */
export function consumeVoiceListen(): boolean {
  if (!pendingListen) return false;
  pendingListen = false;
  return true;
}

export function endVoiceConversation(): void {
  const wasActive = active;
  const stop = stopSpeech;
  active = false;
  speakingMessageId = null;
  stopSpeech = null;
  pendingListen = false;
  if (wasActive) emit({ type: "end" });
  emit({ type: "state", active: false, speaking: false });
  // Silence a clip still reading, or the mic would pick the audio back up.
  if (stop) safeCall(stop);
}

export function _resetVoiceConversation(): void {
  active = false;
  speakingMessageId = null;
  stopSpeech = null;
  pendingListen = false;
  listeners.clear();
}
