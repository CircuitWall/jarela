// Shared Settings sub-tab registry. The Settings panel renders the normal
// tabs; Full mode exposes the advanced destinations in the main navigation's
// Advanced group, which deep-links to the same Settings panel.

export const NORMAL_SETTINGS_SUBS = [
  { id: "credentials", label: "Credentials" },
  { id: "models", label: "Models" },
  { id: "appearance", label: "Appearance" },
  { id: "notifications", label: "Notifications" },
  { id: "logs", label: "Logs" },
] as const;

export const ADVANCED_SETTINGS_SUBS = [
  {
    id: "harness",
    label: "Harnesses",
    description: "Manage harness presets and agent overrides",
  },
  {
    id: "privacy",
    label: "Privacy & security",
    description: "Encryption, redaction, artifacts, and skill consent",
  },
  {
    id: "networking",
    label: "Networking",
    description: "Proxy, allowed sites, and network environment",
  },
  {
    id: "environment",
    label: "Environment variables",
    description: "Runtime JARELA_* overrides",
  },
] as const;

export type NormalSettingsSubId = (typeof NORMAL_SETTINGS_SUBS)[number]["id"];
export type AdvancedSettingsSubId = (typeof ADVANCED_SETTINGS_SUBS)[number]["id"];
export type SettingsSubId = NormalSettingsSubId | AdvancedSettingsSubId;

export function isAdvancedSettingsSub(
  id: string | null | undefined,
): id is AdvancedSettingsSubId {
  return ADVANCED_SETTINGS_SUBS.some((sub) => sub.id === id);
}
