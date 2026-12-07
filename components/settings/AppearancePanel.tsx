"use client";
import { Check, Monitor, Moon, Palette, Sun } from "lucide-react";
import { PanelHeader } from "@/components/ui/PanelHeader";
import { useTheme, type AccentColor, type SurfaceStyle, type Theme } from "@/contexts/ThemeContext";
import { useAppContext, type ExperienceMode } from "@/contexts/AppContext";
import { getAppAccentColor } from "@/lib/env/app-config";

interface CardOption<T extends string> {
  value: T;
  label: string;
  description: string;
  icon?: React.ReactNode;
}

const SECTION_TITLE = "text-[11px] uppercase tracking-wide text-fg-faint mb-2 px-1";

function OptionCards<T extends string>({ title, columns, options, value, onSelect }: {
  title: string;
  columns: string;
  options: CardOption<T>[];
  value: T;
  onSelect: (value: T) => void;
}) {
  return (
    <section>
      <h3 className={SECTION_TITLE}>{title}</h3>
      <div className={`grid grid-cols-1 ${columns} gap-2`}>
        {options.map((o) => {
          const active = value === o.value;
          return (
            <button
              key={o.value}
              type="button"
              onClick={() => onSelect(o.value)}
              aria-pressed={active}
              className={`text-left rounded-lg border px-3 py-2.5 transition-colors ${
                active ? "border-accent bg-accent/10 text-fg" : "border-border bg-surface-2 text-fg-muted hover:bg-surface-3"
              }`}
            >
              {o.icon ? (
                <div className="flex items-center gap-2 mb-1">
                  <span className="text-fg-subtle">{o.icon}</span>
                  <span className="text-sm font-medium text-fg">{o.label}</span>
                </div>
              ) : <div className="text-sm font-medium text-fg mb-1">{o.label}</div>}
              <p className="text-[11px] text-fg-faint leading-snug">{o.description}</p>
            </button>
          );
        })}
      </div>
    </section>
  );
}

export function AppearancePanel() {
  const { state, dispatch } = useAppContext();
  const { theme, setTheme, accentColor, setAccentColor, surfaceStyle, setSurfaceStyle } = useTheme();
  const brandAccentColor = getAppAccentColor();
  const defaultAccent = brandAccentColor ?? "#2563eb";

  const themeOptions: CardOption<Theme>[] = [
    { value: "light",  label: "Light",  icon: <Sun size={14} />,     description: "Bright UI; ignores system preference." },
    { value: "dark",   label: "Dark",   icon: <Moon size={14} />,    description: "Dimmed UI; ignores system preference." },
    { value: "system", label: "System", icon: <Monitor size={14} />, description: "Follow the OS-level light/dark preference." },
  ];

  const modeOptions: CardOption<ExperienceMode>[] = [
    { value: "essential", label: "Essential", description: "Day-to-day surfaces only. Hides Knowledge, Automations, Usage, Capabilities, and the Advanced settings group." },
    { value: "full",      label: "Full",      description: "Everything visible: engine-room tabs, power-user settings, and the Advanced settings group in the main menu." },
  ];

  const hasBrandAccent = brandAccentColor !== null;
  const accentOptions: { value: AccentColor; label: string; swatch: string }[] = [
    { value: "default", label: hasBrandAccent ? "Brand" : "Blue", swatch: defaultAccent },
    ...(hasBrandAccent ? [{ value: "blue" as const, label: "Blue", swatch: "#2563eb" }] : []),
    { value: "teal", label: "Teal", swatch: "#0f766e" },
    { value: "violet", label: "Violet", swatch: "#6d28d9" },
    { value: "rose", label: "Rose", swatch: "#be123c" },
  ];

  const surfaceOptions: CardOption<SurfaceStyle>[] = [
    { value: "ambient", label: "Atmospheric", description: "Keep the background glow and current glass surfaces." },
    { value: "calm", label: "Calm", description: "Keep navigation glass subtle and the background quiet." },
    { value: "liquid", label: "Liquid Glass", description: "Let background colors show through with brighter edge reflections." },
  ];

  function setMode(mode: ExperienceMode) {
    if (mode === state.experienceMode) return;
    dispatch({ type: "SET_EXPERIENCE_MODE", mode });
  }

  return (
    <div className="flex flex-col h-full">
      <PanelHeader icon={<Palette size={14} />} title="Appearance" />

      <div className="workspace-gutter flex-1 overflow-y-auto no-scrollbar py-4 space-y-6">
        <section>
          <h3 className={SECTION_TITLE}>Accent color</h3>
          <div className="flex flex-wrap gap-2">
            {accentOptions.map((option) => {
              const active = accentColor === option.value;
              return (
                <button
                  key={option.value}
                  type="button"
                  onClick={() => setAccentColor(option.value)}
                  aria-label={`${option.label} accent color`}
                  aria-pressed={active}
                  title={option.label}
                  className={`control-tap inline-flex items-center gap-2 rounded-lg border px-2.5 py-1.5 text-xs transition-colors ${
                    active ? "border-accent bg-accent/10 text-fg" : "border-border bg-surface-2 text-fg-muted hover:bg-surface-3"
                  }`}
                >
                  <span className="inline-flex h-4 w-4 items-center justify-center rounded-full" style={{ backgroundColor: option.swatch }}>
                    {active && <Check size={11} className="text-white" />}
                  </span>
                  {option.label}
                </button>
              );
            })}
          </div>
        </section>

        <OptionCards title="Theme" columns="sm:grid-cols-3" options={themeOptions} value={theme} onSelect={setTheme} />
        <OptionCards title="Surface style" columns="sm:grid-cols-2" options={surfaceOptions} value={surfaceStyle} onSelect={setSurfaceStyle} />
        <OptionCards title="Workspace mode" columns="sm:grid-cols-2" options={modeOptions} value={state.experienceMode} onSelect={setMode} />
      </div>
    </div>
  );
}
