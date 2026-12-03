export interface BrowserVoiceOption {
  key: string;
  label: string;
  lang: string;
  local: boolean;
}

function synth(): SpeechSynthesis | null {
  if (typeof window === "undefined") return null;
  const api = window.speechSynthesis;
  return api && typeof api.getVoices === "function" ? api : null;
}

export function browserVoiceKey(voice: SpeechSynthesisVoice): string {
  const uri = (voice.voiceURI ?? "").trim();
  return uri || (voice.name ?? "").trim();
}

export function listBrowserVoices(): BrowserVoiceOption[] {
  const api = synth();
  if (!api) return [];
  const seen = new Set<string>();
  const options: BrowserVoiceOption[] = [];
  for (const voice of api.getVoices()) {
    const key = browserVoiceKey(voice);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    options.push({
      key,
      label: voice.lang ? `${voice.name} — ${voice.lang}` : voice.name,
      lang: voice.lang ?? "",
      local: voice.localService !== false,
    });
  }
  return options.sort((a, b) => a.lang.localeCompare(b.lang) || a.label.localeCompare(b.label));
}

export function resolveBrowserVoice(key: string | null | undefined): SpeechSynthesisVoice | null {
  const wanted = (key ?? "").trim();
  if (!wanted) return null;
  const api = synth();
  if (!api) return null;
  const voices = api.getVoices();
  return voices.find((voice) => voice.voiceURI === wanted)
    ?? voices.find((voice) => voice.name === wanted)
    ?? voices.find((voice) => browserVoiceKey(voice) === wanted)
    ?? null;
}

export function isBrowserVoiceMissing(key: string | null | undefined): boolean {
  const wanted = (key ?? "").trim();
  if (!wanted) return false;
  const api = synth();
  if (!api || api.getVoices().length === 0) return false;
  return resolveBrowserVoice(wanted) === null;
}
