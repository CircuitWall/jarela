"use client";
import { createContext, useCallback, useContext, useEffect, useState, type ReactNode } from "react";
import { readBrowserValue, removeBrowserValue, writeBrowserValue } from "@/lib/ui/browser-store";

const THEMES = ["light", "dark", "system"] as const;
const ACCENT_COLORS = ["default", "blue", "teal", "violet", "rose"] as const;
const SURFACE_STYLES = ["ambient", "calm", "liquid"] as const;

export type Theme = (typeof THEMES)[number];
export type AccentColor = (typeof ACCENT_COLORS)[number];
export type SurfaceStyle = (typeof SURFACE_STYLES)[number];

const STORAGE_KEY = "jarela-theme";
const ACCENT_STORAGE_KEY = "jarela-accent-color";
const SURFACE_STORAGE_KEY = "jarela-surface-style";

function readChoice<T extends string>(key: string, allowed: readonly T[], fallback: T): T {
  const value = readBrowserValue(key);
  return allowed.includes(value as T) ? (value as T) : fallback;
}

const readStored = () => readChoice(STORAGE_KEY, THEMES, "system");

const LIGHT_CHROME = "#ffffff";
const DARK_CHROME = "#09090b";

function resolveChrome(theme: Theme): string {
  if (theme === "light") return LIGHT_CHROME;
  if (theme === "dark") return DARK_CHROME;
  if (typeof window === "undefined") return DARK_CHROME;
  return window.matchMedia("(prefers-color-scheme: dark)").matches ? DARK_CHROME : LIGHT_CHROME;
}

// Keep <meta name="theme-color"> (from the pre-paint script in app/layout.tsx) matching the theme.
function syncChrome(theme: Theme) {
  if (typeof document === "undefined") return;
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) meta.setAttribute("content", resolveChrome(theme));
}

function apply(theme: Theme) {
  if (typeof document === "undefined") return;
  document.documentElement.setAttribute("data-theme", theme);
  syncChrome(theme);
}

function applyAccentColor(accentColor: AccentColor) {
  if (typeof document === "undefined") return;
  if (accentColor === "default") {
    document.documentElement.removeAttribute("data-accent-color");
    return;
  }
  document.documentElement.setAttribute("data-accent-color", accentColor);
}

function applySurfaceStyle(surfaceStyle: SurfaceStyle) {
  if (typeof document === "undefined") return;
  document.documentElement.setAttribute("data-surface-style", surfaceStyle);
}

interface Ctx {
  theme: Theme;
  setTheme: (t: Theme) => void;
  accentColor: AccentColor;
  setAccentColor: (color: AccentColor) => void;
  surfaceStyle: SurfaceStyle;
  setSurfaceStyle: (style: SurfaceStyle) => void;
}

const ThemeContext = createContext<Ctx | null>(null);

export function ThemeProvider({ children }: { children: ReactNode }) {
  // Server state matches the pre-paint script; the effect syncs to the stored values.
  const [theme, setThemeState] = useState<Theme>("system");
  const [accentColor, setAccentColorState] = useState<AccentColor>("blue");
  const [surfaceStyle, setSurfaceStyleState] = useState<SurfaceStyle>("ambient");

  useEffect(() => {
    const stored = readStored();
    const storedAccent = readChoice(ACCENT_STORAGE_KEY, ACCENT_COLORS, "default");
    const storedSurface = readChoice(SURFACE_STORAGE_KEY, SURFACE_STYLES, "ambient");
    setThemeState(stored);
    setAccentColorState(storedAccent);
    setSurfaceStyleState(storedSurface);
    applyAccentColor(storedAccent);
    applySurfaceStyle(storedSurface);
    // When in "system" mode, mirror OS-level changes into the PWA chrome.
    if (typeof window === "undefined") return;
    const mq = window.matchMedia("(prefers-color-scheme: dark)");
    const onChange = () => {
      if (readStored() === "system") syncChrome("system");
    };
    mq.addEventListener?.("change", onChange);
    return () => mq.removeEventListener?.("change", onChange);
  }, []);

  const setTheme = useCallback((t: Theme) => {
    setThemeState(t);
    apply(t);
    writeBrowserValue(STORAGE_KEY, t);
  }, []);

  const setAccentColor = useCallback((color: AccentColor) => {
    setAccentColorState(color);
    applyAccentColor(color);
    if (color === "default") removeBrowserValue(ACCENT_STORAGE_KEY);
    else writeBrowserValue(ACCENT_STORAGE_KEY, color);
  }, []);

  const setSurfaceStyle = useCallback((style: SurfaceStyle) => {
    setSurfaceStyleState(style);
    applySurfaceStyle(style);
    writeBrowserValue(SURFACE_STORAGE_KEY, style);
  }, []);

  return (
    <ThemeContext.Provider value={{ theme, setTheme, accentColor, setAccentColor, surfaceStyle, setSurfaceStyle }}>
      {children}
    </ThemeContext.Provider>
  );
}

export function useTheme() {
  const ctx = useContext(ThemeContext);
  if (!ctx) throw new Error("useTheme must be used within ThemeProvider");
  return ctx;
}
