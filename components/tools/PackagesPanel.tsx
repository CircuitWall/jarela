"use client";

import { Package } from "lucide-react";
import { PanelHeader } from "@/components/ui/PanelHeader";
import { SettingsCard, SettingsGroup } from "@/components/ui/SettingsCard";
import { InstallPanel } from "./InstallPanel";
import { OptionalPackages } from "./OptionalPackages";
import { ToolCatalog } from "./ToolCatalog";
import { UnifiedPackageList } from "./UnifiedPackageList";
import { WebSearchConfigCard } from "./WebSearchConfigCard";
import { InternalToolConfigCard } from "./InternalToolConfigCard";

// Single home for everything that becomes a LangChain tool: install, package list, then drawers.
export function PackagesPanel() {
  return (
    <div>
      <PanelHeader icon={<Package size={14} />} title="Packages" />
      <div className="workspace-gutter py-4 space-y-4">
        <p className="text-xs text-fg-faint">
          Built-in tools ship with Jarela; everything else is added at runtime and can be
          enabled, disabled, or removed. Drop-in tools show their credentials inline.
        </p>
        <InstallPanel />
        <OptionalPackages />
        <UnifiedPackageList />
        <SettingsGroup>
          <InternalToolConfigCard />
          <WebSearchConfigCard />
          <SettingsCard id="catalog" title="Tool catalog">
            <ToolCatalog />
          </SettingsCard>
        </SettingsGroup>
      </div>
    </div>
  );
}
