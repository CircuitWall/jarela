"use client";
import { Button } from "@/components/ui/Button";
import { Notice } from "@/components/ui/Notice";
import { Cpu, Globe, Key, Palette, ScrollText, ServerCog, ShieldCheck, Wrench } from "lucide-react";
import { useState } from "react";
import { api } from "@/api/client";
import { useAppContext } from "@/contexts/AppContext";
import { CredentialsListPanel } from "@/components/credentials/CredentialsPanel";
import { NetworkPanel } from "@/components/integrations/NetworkPanel";
import { ModelsPanel } from "@/components/models/ModelsPanel";
import { HarnessPanel } from "@/components/harness/HarnessPanel";
import { LogsPanel } from "@/components/logs/LogsPanel";
import { EnvVarsPanel } from "@/components/env/EnvVarsPanel";
import { AppearancePanel } from "./AppearancePanel";
import { ArtifactLifecyclePanel } from "./ArtifactLifecyclePanel";
import { SecurityPanel } from "@/components/profile/SecurityPanel";
import { RedactionPanel } from "@/components/profile/RedactionPanel";
import { useSettingsAttention } from "@/hooks/useSettingsAttention";
import { SubTabBar, type SubTabItem } from "@/components/ui/SubTabBar";
import { StatusDot } from "@/components/ui/StatusDot";
import { SettingsCard, SettingsGroup } from "@/components/ui/SettingsCard";

import { confirmAction } from "@/lib/ui/confirm";

// Consolidated home for former top-level tabs; legacy ?tab= deep links still resolve.
// Normal sub-tabs cover day-to-day configuration; advanced ones exist only in Full mode.
const SUBS = [
  { id: "credentials", label: "Credentials", icon: <Key size={13} />, Panel: CredentialsListPanel, tier: "normal" },
  { id: "models", label: "Models", icon: <Cpu size={13} />, Panel: ModelsPanel, tier: "normal" },
  { id: "appearance", label: "Appearance", icon: <Palette size={13} />, Panel: AppearancePanel, tier: "normal" },
  { id: "logs", label: "Logs", icon: <ScrollText size={13} />, Panel: LogsPanel, tier: "normal" },
  { id: "harness", label: "Harnesses", icon: <Wrench size={13} />, Panel: HarnessPanel, tier: "advanced" },
  { id: "privacy", label: "Privacy & security", icon: <ShieldCheck size={13} />, Panel: PrivacySecurityPanel, tier: "advanced" },
  // Full-mode-only here; the legacy ?tab=credentials&item=network route stays
  // reachable in every mode as a compatibility escape hatch for allowed-site
  // revocation and proxy configuration.
  { id: "networking", label: "Networking", icon: <Globe size={13} />, Panel: NetworkPanel, tier: "advanced" },
  { id: "environment", label: "Environment variables", icon: <ServerCog size={13} />, Panel: EnvVarsPanel, tier: "advanced" },
] as const;

type Sub = (typeof SUBS)[number]["id"];

const VALID = new Set<string>(SUBS.map((s) => s.id));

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

  const setSub = (s: Sub) =>
    dispatch({ type: "SET_SELECTION", tab: "settings", itemId: s });

  const visibleSubs = SUBS.filter((s) => s.tier === "normal" || isFullMode);
  const requestedVisible = visibleSubs.some((s) => s.id === requested);
  // Keep the hidden request in `selectedItem.settings`; switching to Full mode then
  // reveals and selects it instead of auto-switching here.
  const active: Sub = requestedVisible ? requested : "credentials";
  const gated = requestedVisible ? null : SUBS.find((s) => s.id === requested);

  const needsAttention = (id: Sub): boolean =>
    (id === "credentials" && attention.credentials) ||
    (id === "models" && attention.models);

  const firstAdvancedId = visibleSubs.find((s) => s.tier === "advanced")?.id;
  const tabItems: SubTabItem<Sub>[] = visibleSubs.map((s) => ({
    id: s.id,
    label: s.label,
    icon: s.icon,
    groupStart: s.id === firstAdvancedId ? "Advanced" : undefined,
    badge: needsAttention(s.id) ? (
      <StatusDot tone="danger" size="xs" label="Needs setup" title="Needs setup" />
    ) : undefined,
  }));

  return (
    <div className="workspace-panel flex h-full min-h-0 flex-col">
      <SubTabBar
        ariaLabel="Settings sub-section"
        tabs={tabItems}
        active={active}
        onChange={setSub}
      />
      <div className="flex-1 min-h-0 overflow-hidden">
        {gated ? (
          <div className="workspace-gutter py-3">
            <Notice>
              <div className="flex flex-wrap items-center gap-2">
                <span role="status">{gated.label} is available in Full mode.</span>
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
        ) : (
          SUBS.filter((s) => s.id === active).map(({ id, Panel }) => <Panel key={id} />)
        )}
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
