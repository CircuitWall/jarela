export interface VoiceModelOption {
  id: string;
  label: string;
}

export interface VoiceOption {
  id: string;
  label: string;
}

/** One model row shared by Gemini constants and OpenRouter discovery. */
export interface VoiceCatalogModel extends VoiceModelOption {
  voices: VoiceOption[];
  formats: Array<"mp3" | "wav">;
}

export interface VoiceCatalogResponse {
  models: VoiceCatalogModel[];
}

/** A catalog row tagged with the provider that can execute it. */
export interface VoiceProviderModel extends VoiceCatalogModel {
  provider: "gemini" | "openrouter";
}

export interface VoiceProviderCatalogResponse {
  models: VoiceProviderModel[];
  /** Per-provider discovery failure; the other providers still returned models. */
  error?: string;
}

/** Keep a saved/custom value selectable when discovery does not return it. */
export function withSavedOption<T extends { id: string; label: string }>(
  options: readonly T[],
  saved: string | null | undefined,
  suffix = "saved",
): T[] {
  const value = saved?.trim();
  if (!value || options.some((option) => option.id === value)) return [...options];
  return [{ id: value, label: `${value} (${suffix})` } as T, ...options];
}

export const GEMINI_VOICES: ReadonlyArray<VoiceOption> = [
  { id: "Zephyr",      label: "Zephyr · bright" },
  { id: "Puck",        label: "Puck · upbeat" },
  { id: "Charon",      label: "Charon · informative" },
  { id: "Kore",        label: "Kore · firm" },
  { id: "Fenrir",      label: "Fenrir · excitable" },
  { id: "Leda",        label: "Leda · youthful" },
  { id: "Orus",        label: "Orus · firm" },
  { id: "Aoede",       label: "Aoede · breezy" },
  { id: "Callirrhoe",  label: "Callirrhoe · easy-going" },
  { id: "Autonoe",     label: "Autonoe · bright" },
  { id: "Enceladus",   label: "Enceladus · breathy" },
  { id: "Iapetus",     label: "Iapetus · clear" },
  { id: "Umbriel",     label: "Umbriel · easy-going" },
  { id: "Algieba",     label: "Algieba · smooth" },
  { id: "Despina",     label: "Despina · smooth" },
  { id: "Erinome",     label: "Erinome · clear" },
  { id: "Algenib",     label: "Algenib · gravelly" },
  { id: "Rasalgethi",  label: "Rasalgethi · informative" },
  { id: "Laomedeia",   label: "Laomedeia · upbeat" },
  { id: "Achernar",    label: "Achernar · soft" },
  { id: "Alnilam",     label: "Alnilam · firm" },
  { id: "Schedar",     label: "Schedar · even" },
  { id: "Gacrux",      label: "Gacrux · mature" },
  { id: "Pulcherrima", label: "Pulcherrima · forward" },
  { id: "Achird",      label: "Achird · friendly" },
  { id: "Zubenelgenubi", label: "Zubenelgenubi · casual" },
  { id: "Vindemiatrix", label: "Vindemiatrix · gentle" },
  { id: "Sadachbia",   label: "Sadachbia · lively" },
  { id: "Sadaltager",  label: "Sadaltager · knowledgeable" },
  { id: "Sulafat",     label: "Sulafat · warm" },
];

export const GEMINI_TTS_MODELS: ReadonlyArray<VoiceModelOption> = [
  { id: "gemini-2.5-flash-preview-tts", label: "Flash TTS (fast, cheap)" },
  { id: "gemini-2.5-pro-preview-tts",   label: "Pro TTS (higher quality)" },
];

export const GEMINI_STT_MODELS: ReadonlyArray<VoiceModelOption> = [
  { id: "gemini-2.5-flash", label: "Flash (fast, multilingual)" },
  { id: "gemini-2.5-pro",   label: "Pro (slower, more accurate)" },
];
