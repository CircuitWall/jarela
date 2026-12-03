"use client";
import { useAppContext } from "@/contexts/AppContext";
import { MCPPanel } from "@/components/mcp/MCPPanel";
import { SkillsPanel } from "@/components/skills/SkillsPanel";
import { BridgesPanel } from "@/components/bridges/BridgesPanel";
import { BrowserPanel } from "@/components/tools/BrowserPanel";
import { PackagesPanel } from "./PackagesPanel";
import { SubTabBar, type SubTabItem } from "@/components/ui/SubTabBar";

// Tools sub-tabs by ownership model: Packages (everything that becomes a LangChain tool), Skills, MCP,
// Bridges, and Browser. Knowledge and Credentials live elsewhere.

type Sub =
  | "packages"
  | "browser"
  | "skills"
  | "mcp"
  | "bridges";

const SUBS: Sub[] = ["packages", "browser", "skills", "mcp", "bridges"];

const SUB_TITLES: Record<Sub, string> = {
  packages: "Packages",
  browser: "Browser",
  skills: "Skills",
  mcp: "MCP servers",
  bridges: "Bridges",
};

// Old sub-tab ids redirect to their new home so existing deep links keep resolving.
const LEGACY_SUBS: Record<string, Sub> = {
  builtin: "packages",
  extensions: "packages",
};

export function ToolsPanel() {
  const { state, dispatch } = useAppContext();
  const raw = state.selectedItem.tools;
  const mapped = raw && LEGACY_SUBS[raw] ? LEGACY_SUBS[raw] : raw;
  const active: Sub = (SUBS as string[]).includes(mapped ?? "")
    ? (mapped as Sub)
    : "packages";

  const setSub = (s: Sub) => dispatch({ type: "SET_SELECTION", tab: "tools", itemId: s });

  const tabItems: SubTabItem<Sub>[] = SUBS.map((s) => ({ id: s, label: SUB_TITLES[s] }));

  return (
    <div className="flex flex-col h-full min-h-0">
      <SubTabBar
        ariaLabel="Tools sub-section"
        tabs={tabItems}
        active={active}
        onChange={setSub}
      />
      <div className="flex-1 min-h-0 overflow-y-auto overflow-x-hidden">
        {active === "packages" && <PackagesPanel />}
        {active === "browser" && <BrowserPanel />}
        {active === "skills" && <SkillsPanel />}
        {active === "mcp" && <MCPPanel />}
        {active === "bridges" && <BridgesPanel />}
      </div>
    </div>
  );
}

