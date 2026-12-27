"use client";
import { Button } from "@/components/ui/Button";
import { Notice } from "@/components/ui/Notice";
import { Bell, ChevronRight, Cpu, Globe, Key, Palette, ScrollText, ServerCog, ShieldCheck, Wrench } from "lucide-react";
import { useState, type ComponentType, type ReactNode } from "react";
import { api } from "@/api/client";
import { useAppContext } from "@/contexts/AppContext";
import { CredentialsListPanel } from "@/components/credentials/CredentialsPanel";
import { NetworkPanel } from "@/components/integrations/NetworkPanel";
import { ModelsPanel } from "@/components/models/ModelsPanel";
import { HarnessPanel } from "@/components/harness/HarnessPanel";
import { LogsPanel } from "@/components/logs/LogsPanel";
import { EnvVarsPanel } from "@/components/env/EnvVarsPanel";
import { AppearancePanel } from "./AppearancePanel";
import { NotificationSettingsPanel } from "./NotificationSettingsPanel";
import { ArtifactLifecyclePanel } from "./ArtifactLifecyclePanel";
import { SecurityPanel } from "@/components/profile/SecurityPanel";
import { RedactionPanel } from "@/components/profile/RedactionPanel";
import { useSettingsAttention } from "@/hooks/useSettingsAttention";
import { SubTabBar, type SubTabItem } from "@/components/ui/SubTabBar";
import { StatusDot } from "@/components/ui/StatusDot";
import { SettingsCard, SettingsGroup } from "@/components/ui/SettingsCard";
import {
  ADVANCED_SETTINGS_SUBS,
  NORMAL_SETTINGS_SUBS,
  isAdvancedSettingsSub,
  type AdvancedSettingsSubId,
  type NormalSettingsSubId,
  type SettingsSubId,
} from "./settings-subs";

import { confirmAction } from "@/lib/ui/confirm";

const NORMAL_PANELS: Record<NormalSettingsSubId, ComponentType> = {
  credentials: CredentialsListPanel,
  models: ModelsPanel,
  appearance: AppearancePanel,
  notifications: NotificationSettingsPanel,
  logs: LogsPanel,
};

const ADVANCED_PANELS: Record<AdvancedSettingsSubId, ComponentType> = {
  harness: HarnessPanel,
  privacy: PrivacySecurityPanel,
  networking: NetworkPanel,
  environment: EnvVarsPanel,
};

const NORMAL_ICONS: Record<NormalSettingsSubId, ReactNode> = {
  credentials: <Key size={13} />,
  models: <Cpu size={13} />,
  appearance: <Palette size={13} />,
  notifications: <Bell size={13} />,
  logs: <ScrollText size={13} />,
};

const ADVANCED_ICONS: Record<AdvancedSettingsSubId, ReactNode> = {
  harness: <Wrench size={13} />,
  privacy: <ShieldCheck size={13} />,
  networking: <Globe size={13} />,
  environment: <ServerCog size={13} />,
};

const ADVANCED_BY_ID = Object.fromEntries(
  ADVANCED_SETTINGS_SUBS.map((sub) => [sub.id, sub]),
) as Record<AdvancedSettingsSubId, (typeof ADVANCED_SETTINGS_SUBS)[number]>;

type Sub = SettingsSubId;

const VALID = new Set<string>([
  ...NORMAL_SETTINGS_SUBS.map((s) => s.id),
  ...ADVANCED_SETTINGS_SUBS.map((s) => s.id),
]);

// Pre-reorder sub-tab ids keep resolving for old deep links and saved selections.
const LEGACY_SUBS: Record<string, Sub> = {
  defaults: "environment",
  harness: "harness",
};

function parseSub(raw: string | undefined): Sub {
  if (!raw) return "credentials";
  const mapped = LEGACY_SUBS[raw] ?? raw;
  return VALID.has(mapped) ? (mapped as Sub) : "credentials";
}

export function SettingsPanel() {
  const { state, dispatch } = useAppContext();
  const isFullMode = state.experienceMode === "full";
  const requested = parseSub(state.selectedItem.settings);
  const attention = useSettingsAttention();

  const setSub = (s: NormalSettingsSubId) =>
    dispatch({ type: "SET_SELECTION", tab: "settings", itemId: s });

  const needsAttention = (id: NormalSettingsSubId): boolean =>
    (id === "credentials" && attention.credentials) ||
    (id === "models" && attention.models);

  const normalTabItems: SubTabItem<NormalSettingsSubId>[] = NORMAL_SETTINGS_SUBS.map((s) => ({
    id: s.id,
    label: s.label,
    icon: NORMAL_ICONS[s.id],
    badge: needsAttention(s.id) ? (
      <StatusDot tone="danger" size="xs" label="Needs setup" title="Needs setup" />
    ) : undefined,
  }));

  if (isAdvancedSettingsSub(requested)) {
    const advanced = ADVANCED_BY_ID[requested];
    const AdvancedPanel = ADVANCED_PANELS[requested];

    if (!isFullMode) {
      return (
        <div className="workspace-panel flex h-full min-h-0 flex-col">
          <SubTabBar
            ariaLabel="Settings sub-section"
            tabs={normalTabItems}
            active="credentials"
            onChange={setSub}
          />
          <div className="flex-1 min-h-0 overflow-hidden">
            <div className="workspace-gutter py-3">
              <Notice>
                <div className="flex flex-wrap items-center gap-2">
                  <span role="status">
                    {advanced.label} is available in Full mode from the Advanced menu.
                  </span>
                  <Button
                    variant="secondary"
                    size="sm"
                    onClick={() => dispatch({ type: "SET_EXPERIENCE_MODE", mode: "full" })}
                  >
                    Switch to Full mode
                  </Button>
                </div>
              </Notice>
            </div>
          </div>
        </div>
      );
    }

    return (
      <div className="workspace-panel flex h-full min-h-0 flex-col">
        <div className="workspace-gutter flex shrink-0 items-center gap-1.5 border-b border-border py-2">
          <Button variant="ghost" size="sm" onClick={() => setSub("credentials")}>
            Settings
          </Button>
          <ChevronRight size={12} className="text-fg-faint" aria-hidden />
          <span className="inline-flex items-center gap-1.5 text-sm font-medium text-fg">
            {ADVANCED_ICONS[requested]}
            {advanced.label}
          </span>
        </div>
        <div className="flex-1 min-h-0 overflow-hidden">
          <AdvancedPanel />
        </div>
      </div>
    );
  }

  const activeNormal: NormalSettingsSubId = NORMAL_SETTINGS_SUBS.some((s) => s.id === requested)
    ? (requested as NormalSettingsSubId)
    : "credentials";
  const NormalPanel = NORMAL_PANELS[activeNormal];

  return (
    <div className="workspace-panel flex h-full min-h-0 flex-col">
      <SubTabBar
        ariaLabel="Settings sub-section"
        tabs={normalTabItems}
        active={activeNormal}
        onChange={setSub}
      />
      <div className="flex-1 min-h-0 overflow-hidden">
        <NormalPanel />
      </div>
    </div>
  );
}

// Encryption PIN, redaction, artifact lifecycle, and system controls.
function PrivacySecurityPanel() {
  return (
    <div className="workspace-gutter h-full w-full overflow-y-auto py-3 no-scrollbar">
      <SettingsGroup defaultOpenId="pin">
        <SecurityPanel />
        <RedactionPanel />
        <ArtifactLifecyclePanel />
        <SystemControlCard />
      </SettingsGroup>
    </div>
  );
}

// Danger zone: abort every in-flight run, or restart via the supervisor.
function SystemControlCard() {
  const [busy, setBusy] = useState<"abort" | "restart" | null>(null);
  const [status, setStatus] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function run(kind: "abort" | "restart", message: string, confirmLabel: string, action: () => Promise<string>) {
    if (busy) return;
    if (!(await confirmAction({ message, destructive: true, confirmLabel }))) return;
    setBusy(kind);
    setError(null);
    setStatus(null);
    try {
      setStatus(await action());
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(null);
    }
  }

  const onAbort = () => run(
    "abort",
    "Abort every ongoing agent run and tool call?\n\nThe process keeps running; bridges, scheduler, and the DB stay up.",
    "Abort",
    async () => `Aborted ${(await api.system.abort("user clicked Abort in Settings")).aborted} run(s).`,
  );

  const onRestart = () => run(
    "restart",
    "Restart the Jarela server?\n\nIn-flight runs will be aborted; the supervisor (Task Scheduler / systemd / launchd) will relaunch the process. If you're running via `npm start`, you will have to relaunch manually.",
    "Restart",
    async () => {
      await api.system.restart("user clicked Restart in Settings");
      return "Restart requested. The server will exit shortly; refresh once it is back up.";
    },
  );

  return (
    <SettingsCard
      id="system"
      title="System control"
      description="Escape hatches when something is stuck. Aborting cancels every ongoing agent run and tool call without restarting the server. Restarting exits the process; a supervisor (Task Scheduler / systemd / launchd) will relaunch it."
    >
      <div className="flex flex-wrap gap-2">
        <Button variant="secondary" size="sm" onClick={() => { void onAbort(); }} disabled={busy !== null}>
          {busy === "abort" ? "Aborting…" : "Abort ongoing work"}
        </Button>
        <button
          type="button"
          onClick={() => { void onRestart(); }}
          disabled={busy !== null}
          className="text-xs px-3 py-1.5 rounded-lg border border-red-500/30 bg-red-500/10 hover:bg-red-500/20 text-red-400 disabled:opacity-50"
        >
          {busy === "restart" ? "Restarting…" : "Restart server"}
        </button>
      </div>
      {status && (
        <p className="mt-2 text-xs text-fg-muted">{status}</p>
      )}
      {error && (
        <p className="mt-2 text-xs text-red-400">Error: {error}</p>
      )}
    </SettingsCard>
  );
}
