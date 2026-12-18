"use client";
import { InlineMessage } from "@/components/ui/InlineMessage";
import { Mic, Paperclip, Send, Square, X, Check } from "lucide-react";
import { useEffect, useMemo, useRef, useState, type ChangeEvent, type ClipboardEvent, type KeyboardEvent, type ReactNode } from "react";
import { uploadBinaryFile, uploadImageFile } from "@/api/client";
import type { ContentPart } from "@/api/types";
import { downscaleImageFile } from "@/lib/attachments/downscale-image";
import { errorMessage } from "@/lib/utils/error";
import { normalizeSttEngine } from "@/lib/voice/stt/types";
import { unlockBrowserSpeech } from "@/lib/voice/tts/browser";
import { startBrowserCapture } from "./voice-browser-capture";
import { startServerCapture } from "./voice-server-capture";
import type { CaptureControls } from "./voice-capture-types";
import {
  consumeVoiceListen,
  endVoiceConversation,
  getVoiceConversationState,
  stopVoiceSpeech,
  subscribeVoiceConversation,
} from "./voice-conversation";

interface Props {
  attachments: ContentPart[];
  onAttachmentsChange: (a: ContentPart[]) => void;
  // Send / Enter: the caller picks idle-send vs steer.
  onSubmit: (text: string) => void;
  // Cmd/Ctrl+Enter: always queue this turn.
  onQueue: (text: string) => void;
  onStop: () => void;
  streaming: boolean;
  disabled?: boolean;
  placeholder?: string;
  // ADR-0123 — hands-free voice input; the capture engine is picked per agent.
  voiceEnabled?: boolean;
  voiceSttEngine?: string | null;
  agentId?: string | null;
  onVoiceTranscript?: (text: string) => void;
}

const ACCEPT = "image/*,text/*,.ts,.tsx,.js,.jsx,.json,.md,.py,.go,.rs,.yaml,.yml,.toml,.sh,.sql,.pdf";
const IMAGE_EXT_RE = /\.(avif|bmp|gif|heic|heif|jpe?g|png|svg|tiff?|webp)$/i;
const NO_SPEECH = "No speech was detected.";
const CONVERSATION_SILENCE = "Voice conversation ended after 5 seconds of silence.";

// Keep in sync with the literal handlers in useChatSubmitHandlers.
const SLASH_COMMANDS: Array<{ name: string; description: string }> = [
  { name: "/new", description: "save session to memory and start fresh" },
  { name: "/btw", description: "redirect: steer the running agent with this" },
];

// Gates `focus({preventScroll:true})` so iOS PWAs don't scroll the layout viewport;
// keyboard sizing is handled by the `--actual-vh` bootstrap in app/layout.tsx.
function isIosStandalonePwa(): boolean {
  if (typeof window === "undefined") return false;
  if (!/iPhone|iPad|iPod/i.test(window.navigator.userAgent || "")) return false;
  return window.matchMedia("(display-mode: standalone)").matches
    || window.matchMedia("(display-mode: fullscreen)").matches
    || window.matchMedia("(display-mode: minimal-ui)").matches
    || (window.navigator as Navigator & { standalone?: boolean }).standalone === true;
}

function fileToContentPart(file: File): Promise<ContentPart> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    if (file.type.startsWith("image/") || IMAGE_EXT_RE.test(file.name)) {
      downscaleImageFile(file).then((image) => uploadImageFile(image)).then(resolve, reject);
    } else if (file.type === "application/pdf") {
      uploadBinaryFile(file).then(resolve, reject);
    } else {
      reader.onload = () => resolve({ type: "file", name: file.name, media_type: file.type || "text/plain", data: reader.result as string });
      reader.onerror = () => reject(new Error(`Failed to read ${file.name}`));
      reader.readAsText(file);
    }
  });
}

function attachmentKey(a: ContentPart, i: number): string {
  if (a.type === "text") return `text:${i}:${a.text.length}`;
  if (a.type === "image_ref") return `image_ref:${a.media_type}:${a.name}`;
  if (a.type === "file_ref") return `file_ref:${a.media_type}:${a.name}:${a.filename}`;
  const name = a.type === "file" ? a.name : "";
  return `${a.type}:${a.media_type}:${name}:${a.data.length}:${a.data.slice(0, 16)}`;
}

export function InputBar({ attachments, onAttachmentsChange, onSubmit, onQueue, onStop, streaming, disabled, placeholder, voiceEnabled, voiceSttEngine, agentId, onVoiceTranscript }: Props) {
  // Text state stays local: lifting it would re-render the whole message list per keystroke.
  const fileInputRef = useRef<HTMLInputElement>(null);
  const { recording, paused, transcribing, partial, voiceError, iosPwaFix, autoEnd, voiceSpeaking, startRecording, cancelRecording, finishRecording } = useVoiceRecording({ voiceEnabled, agentId, voiceSttEngine, onVoiceTranscript });

  const { value, setValue, textareaRef, setHlIdx, suggestions, showSuggestions, activeIdx, applySuggestion, fireSubmit, handleKeyDown } = useComposerText({ streaming, disabled, attachments, onSubmit, onQueue });

  const { handlePaste, handleFileChange, removeAttachment } = useComposerAttachments({ onAttachmentsChange, attachments });

  return (
    <div className="workspace-gutter chat-composer shrink-0 border-t border-border/30 bg-surface/60 backdrop-blur-md pt-2">
      <AttachmentPreviews attachments={attachments} removeAttachment={removeAttachment} />
      <div className="relative flex gap-2 items-end">
        {/* Slash-command popover, floating above the input. */}
        {showSuggestions && (
          <div className="absolute left-[52px] right-[52px] bottom-full mb-1 z-10 max-h-48 overflow-y-auto rounded-xl border border-border/60 bg-surface-2/95 shadow-lg backdrop-blur">
            {suggestions.map((s, i) => (
              <button
                key={s.name}
                type="button"
                onMouseDown={(e) => { e.preventDefault(); applySuggestion(s.name); }}
                onMouseEnter={() => setHlIdx(i)}
                className={`w-full text-left px-3 py-2 flex items-baseline gap-2 text-sm transition-colors ${i === activeIdx ? "bg-surface-3 text-fg" : "text-fg-muted hover:bg-surface-3/60"
                  }`}
              >
                <span className="font-mono text-accent">{s.name}</span>
                <span className="text-xs text-fg-faint truncate">{s.description}</span>
              </button>
            ))}
            <div className="px-3 py-1 text-[10px] text-fg-faint border-t border-border/40">
              Tab to complete · ↑↓ to navigate · Esc to clear
            </div>
          </div>
        )}

        <input
          ref={fileInputRef}
          type="file"
          multiple
          accept={ACCEPT}
          className="hidden"
          onChange={handleFileChange}
          disabled={disabled}
        />

        <button
          onClick={() => fileInputRef.current?.click()}
          disabled={disabled || streaming}
          className={`${ICON_BTN} text-fg-faint hover:text-fg hover:bg-surface-3`}
          title="Attach file or image"
        >
          <Paperclip size={16} />
        </button>

        {voiceEnabled && agentId && (
          <VoiceCaptureControls
            recording={recording}
            autoEnd={autoEnd}
            transcribing={transcribing}
            disabled={disabled}
            streaming={streaming}
            voiceSpeaking={voiceSpeaking}
            onFinish={finishRecording}
            onCancel={cancelRecording}
            onStart={() => { void startRecording(); }}
          />
        )}

        <textarea
          className="flex-1 min-w-0 resize-none bg-surface-3/60 text-fg text-sm rounded-xl px-3 py-2 border border-border/60 focus:outline-none focus:ring-1 focus:ring-accent focus:border-accent/40 placeholder:text-fg-faint max-h-[84px] min-h-[44px] transition-colors"
          ref={textareaRef}
          placeholder={placeholder ?? "Message…"}
          rows={1}
          value={value}
          onMouseDown={(e) => {
            if (iosPwaFix) {
              e.preventDefault();
              e.currentTarget.focus({ preventScroll: true });
            }
          }}
          onChange={(e) => {
            setValue(e.target.value);
            e.target.style.height = "auto";
            e.target.style.height = `${Math.min(e.target.scrollHeight, 84)}px`;
          }}
          onKeyDown={handleKeyDown}
          onPaste={handlePaste}
          disabled={disabled}
        />

        {(streaming || voiceSpeaking) && (
          <button
            onClick={() => { if (voiceSpeaking) stopVoiceSpeech(); else onStop(); }}
            className="glass-btn-stop shrink-0 h-11 w-11 flex items-center justify-center rounded-xl text-white transition-colors"
            title={voiceSpeaking ? "Stop reading and listen" : "Stop (interrupt the run — typing steers instead)"}
            aria-label={voiceSpeaking ? "Stop reading and listen" : "Stop"}
          >
            <Square size={16} />
          </button>
        )}
        <button
          onClick={fireSubmit}
          disabled={(!value.trim() && !attachments.length) || disabled}
          className="glass-btn-send shrink-0 h-11 w-11 flex items-center justify-center rounded-xl text-white transition-colors disabled:opacity-40 disabled:cursor-not-allowed"
          title={streaming
            ? "Steer — the agent picks this up at its next step (⌘/Ctrl+Enter to queue for after)"
            : "Send (⌘/Ctrl+Enter to queue)"}
          aria-label={streaming ? "Steer" : "Send"}
        >
          <Send size={16} />
        </button>
      </div>
      {voiceError && <InlineMessage tone="error" className="mt-1">{voiceError}</InlineMessage>}
      {voiceSpeaking && !recording && !transcribing && <VoiceHint>Reading the reply — press Stop to interrupt and speak.</VoiceHint>}
      {recording && !voiceError && <VoiceHint>{paused ? "Paused — keep talking to continue, or tap cancel." : partial || "Listening…"}</VoiceHint>}
      {transcribing && !voiceError && <VoiceHint>Transcribing…</VoiceHint>}
    </div>
  );
}

function VoiceHint({ children }: { children: ReactNode }) {
  return <p className="mt-1 text-[11px] text-fg-faint" aria-live="polite">{children}</p>;
}

const ICON_BTN = "shrink-0 h-11 w-11 flex items-center justify-center rounded-xl transition-colors disabled:opacity-40 disabled:cursor-not-allowed";

function VoiceCaptureControls({ recording, autoEnd, transcribing, disabled, streaming, voiceSpeaking, onFinish, onCancel, onStart }: {
  recording: boolean;
  autoEnd: boolean;
  transcribing: boolean;
  disabled: boolean | undefined;
  streaming: boolean;
  voiceSpeaking: boolean;
  onFinish: () => void;
  onCancel: () => void;
  onStart: () => void;
}) {
  return (
    <>
      {recording && !autoEnd && (
        <button
          onClick={onFinish}
          disabled={transcribing}
          className={`${ICON_BTN} text-fg-faint hover:text-fg hover:bg-surface-3`}
          title="Finish recording now"
          aria-label="Finish recording"
        >
          <Check size={16} />
        </button>
      )}
      <button
        onClick={recording ? onCancel : onStart}
        disabled={disabled || streaming || transcribing || voiceSpeaking}
        className={`${ICON_BTN} ${recording ? "bg-rose-500 text-white animate-pulse" : "text-fg-faint hover:text-fg hover:bg-surface-3"}`}
        title={recording ? "Cancel voice input" : transcribing ? "Transcribing…" : "Record voice message"}
        aria-label={recording ? "Cancel voice input" : "Record voice message"}
      >
        {recording ? <X size={16} /> : <Mic size={16} />}
      </button>
    </>
  );
}

function useVoiceRecording({ voiceEnabled, agentId, voiceSttEngine, onVoiceTranscript }: {
  voiceEnabled: boolean | undefined;
  agentId: string | null | undefined;
  voiceSttEngine: string | null | undefined;
  onVoiceTranscript: ((text: string) => void) | undefined;
}) {
  const [recording, setRecording] = useState(false);
  const [paused, setPaused] = useState(false);
  const [autoEnd, setAutoEnd] = useState(true);
  const [transcribing, setTranscribing] = useState(false);
  const [partial, setPartial] = useState("");
  const [voiceError, setVoiceError] = useState<string | null>(null);
  const [voiceSpeaking, setVoiceSpeaking] = useState(() => getVoiceConversationState().speaking);
  const controlsRef = useRef<CaptureControls | null>(null);
  const conversationRef = useRef(false);
  const recordingRef = useRef(recording);
  const transcribingRef = useRef(transcribing);
  const startConversationRef = useRef<() => void>(() => {});
  const voiceReadyRef = useRef(false);
  recordingRef.current = recording;
  transcribingRef.current = transcribing;
  voiceReadyRef.current = !!voiceEnabled && !!agentId;
  const iosPwaFix = isIosStandalonePwa();
  const engine = normalizeSttEngine(voiceSttEngine);

  // Leaves conversation mode, reporting whether it was active.
  function leaveConversation(): boolean {
    const inConversation = conversationRef.current;
    conversationRef.current = false;
    return inConversation;
  }

  // Conversation mode's 5 s leading-silence window ends the loop instead of holding the mic.
  function handleCaptureError(message: string) {
    const inConversation = leaveConversation();
    setVoiceError(inConversation && message === NO_SPEECH ? CONVERSATION_SILENCE : message);
    if (inConversation) endVoiceConversation();
  }

  function accept(text: string) {
    const trimmed = text.trim();
    if (!trimmed) return handleCaptureError(NO_SPEECH);
    conversationRef.current = false;
    onVoiceTranscript?.(trimmed);
  }

  async function startRecording(options?: { conversation?: boolean }) {
    if (!agentId || !voiceReadyRef.current || recordingRef.current || transcribingRef.current) return;
    // iOS Safari drops `speak()` calls not armed by a gesture; the mic press is the one we get.
    unlockBrowserSpeech();
    const conversation = options?.conversation === true;
    // A manual capture replaces any lingering conversation loop.
    if (!conversation) endVoiceConversation();
    conversationRef.current = conversation;
    setVoiceError(null);
    setPartial("");
    setPaused(false);
    const captureOptions = conversation ? { noSpeechMs: 5_000 } : undefined;
    const handlers = {
      onRecording: setRecording,
      onPaused: setPaused,
      onPartial: setPartial,
      onAutoEnd: setAutoEnd,
      onTranscribing: setTranscribing,
      onTranscript: accept,
      onError: handleCaptureError,
    };
    try {
      if (engine === "browser") {
        setAutoEnd(true);
        controlsRef.current = startBrowserCapture(handlers, captureOptions);
      } else {
        controlsRef.current = await startServerCapture({ ...handlers, agentId, engine }, captureOptions);
      }
    } catch (err) {
      const inConversation = leaveConversation();
      setVoiceError(errorMessage(err));
      setRecording(false);
      setPaused(false);
      if (inConversation) endVoiceConversation();
    }
  }

  startConversationRef.current = () => {
    void startRecording({ conversation: true });
  };

  useEffect(() => {
    function startConversationCapture(): boolean {
      if (recordingRef.current || transcribingRef.current) return true;
      if (!voiceReadyRef.current) return false;
      startConversationRef.current();
      return true;
    }
    return subscribeVoiceConversation((event) => {
      if (event.type === "state") {
        setVoiceSpeaking(event.speaking);
        return false;
      }
      if (event.type === "listen") return startConversationCapture();
      if (event.type === "end") setVoiceSpeaking(false);
      return false;
    });
  }, []);

  useEffect(() => {
    if (voiceEnabled && agentId && consumeVoiceListen()) startConversationRef.current();
  }, [voiceEnabled, agentId]);

  useEffect(() => () => {
    controlsRef.current?.cancel();
    controlsRef.current = null;
    if (conversationRef.current) endVoiceConversation();
  }, []);

  function cancelRecording() {
    const inConversation = leaveConversation();
    controlsRef.current?.cancel();
    controlsRef.current = null;
    if (inConversation) endVoiceConversation();
  }

  function finishRecording() {
    controlsRef.current?.finish();
    controlsRef.current = null;
  }

  return { recording, paused, transcribing, partial, voiceError, iosPwaFix, autoEnd, voiceSpeaking, startRecording, cancelRecording, finishRecording };
}

function useComposerText({ streaming, disabled, attachments, onSubmit, onQueue }: {
  streaming: boolean;
  disabled: boolean | undefined;
  attachments: ContentPart[];
  onSubmit: (text: string) => void;
  onQueue: (text: string) => void;
}) {
  const [value, setValue] = useState("");
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const [hlIdx, setHlIdx] = useState(0);

  // Collapse the auto-grown textarea once the input is cleared.
  useEffect(() => {
    if (value.length === 0 && textareaRef.current) textareaRef.current.style.height = "auto";
  }, [value]);

  // Autocomplete only while the whole input is a single `/`-prefixed token.
  const suggestions = useMemo(() => {
    const trimmed = value.trimStart();
    if (!trimmed.startsWith("/") || /\s/.test(trimmed)) return [];
    const q = trimmed.toLowerCase();
    return SLASH_COMMANDS.filter((c) => c.name.startsWith(q));
  }, [value]);
  const showSuggestions = suggestions.length > 0 && !streaming && !disabled;
  const activeIdx = Math.min(hlIdx, Math.max(suggestions.length - 1, 0));

  function applySuggestion(name: string) {
    setValue(`${name} `);
    setHlIdx(0);
  }

  function fireTurn(submit: Props["onSubmit"]) {
    if (disabled) return;
    if (!value.trim() && !attachments.length) return;
    const text = value;
    setValue("");
    submit(text);
  }
  const fireSubmit = () => fireTurn(onSubmit);
  const fireQueue = () => fireTurn(onQueue);

  function handleKeyDown(e: KeyboardEvent<HTMLTextAreaElement>) {
    if (showSuggestions) {
      if (e.key === "Tab" || (e.key === "Enter" && !e.shiftKey)) {
        // Enter completes only a partial command, so `/new<Enter>` still submits.
        const exact = suggestions.find((s) => s.name === value.trim());
        if (!(e.key === "Enter" && exact)) {
          e.preventDefault();
          applySuggestion(suggestions[activeIdx].name);
          return;
        }
      } else if (e.key === "ArrowDown") {
        e.preventDefault();
        setHlIdx((i) => (i + 1) % suggestions.length);
        return;
      } else if (e.key === "ArrowUp") {
        e.preventDefault();
        setHlIdx((i) => (i - 1 + suggestions.length) % suggestions.length);
        return;
      } else if (e.key === "Escape") {
        e.preventDefault();
        setValue("");
        return;
      }
    }

    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      if (e.metaKey || e.ctrlKey) fireQueue();
      else fireSubmit();
    }
  }

  return { value, setValue, textareaRef, setHlIdx, suggestions, showSuggestions, activeIdx, applySuggestion, fireSubmit, handleKeyDown };
}

function AttachmentPreviews({ attachments, removeAttachment }: {
  attachments: ContentPart[];
  removeAttachment: (idx: number) => void;
}) {
  if (attachments.length === 0) return null;
  return (
    <div className="flex flex-wrap gap-2 mb-2">
      {attachments.map((a, i) => {
        const imageSrc = a.type === "image"
          ? `data:${a.media_type};base64,${a.data}`
          : a.type === "image_ref" ? `/api/v1/files/${encodeURIComponent(a.thumbnail_name ?? a.name)}` : null;
        // Content-derived key: index keys flashed the wrong preview into a survivor's slot.
        return (
          <div key={attachmentKey(a, i)} className="relative group shrink-0">
            {imageSrc ? (
              // eslint-disable-next-line @next/next/no-img-element
              <img src={imageSrc} alt="attachment" className="h-14 w-14 object-cover rounded-lg border border-border" />
            ) : (
              <div className="h-10 px-2.5 flex items-center gap-1.5 rounded-lg border border-border bg-surface-3 text-[11px] text-fg-muted max-w-[140px]">
                <Paperclip size={11} className="shrink-0 text-fg-faint" />
                <span className="truncate">{a.type === "file_ref" ? a.filename : (a as ContentPart & { name: string }).name}</span>
              </div>
            )}
            <button
              onClick={() => removeAttachment(i)}
              className="absolute -top-1.5 -right-1.5 hidden group-hover:flex w-4 h-4 rounded-full bg-surface-3 text-fg items-center justify-center"
            >
              <X size={9} />
            </button>
          </div>
        );
      })}
    </div>
  );
}

function useComposerAttachments({ onAttachmentsChange, attachments }: {
  onAttachmentsChange: (a: ContentPart[]) => void;
  attachments: ContentPart[];
}) {
  function handlePaste(e: ClipboardEvent<HTMLTextAreaElement>) {
    const items = Array.from(e.clipboardData.items);
    const imageItems = items.filter((i) => i.kind === "file" && i.type.startsWith("image/"));
    if (!imageItems.length) return;
    e.preventDefault();
    const files = imageItems.map((item) => item.getAsFile()).filter((file): file is File => !!file);
    Promise.all(files.map(fileToContentPart))
      .then((parts) => { onAttachmentsChange([...attachments, ...parts]); })
      .catch(console.error);
  }

  async function handleFileChange(e: ChangeEvent<HTMLInputElement>) {
    const files = Array.from(e.target.files ?? []);
    if (!files.length) return;
    const parts = await Promise.all(files.map(fileToContentPart)).catch((err) => { console.error(err); return []; });
    onAttachmentsChange([...attachments, ...parts]);
    e.target.value = "";
  }

  function removeAttachment(idx: number) {
    onAttachmentsChange(attachments.filter((_, i) => i !== idx));
  }

  return { handlePaste, handleFileChange, removeAttachment };
}
