"use client";
import { Menu } from "lucide-react";
import { Activity, useCallback, useEffect, useRef, useState, type Dispatch, type RefObject, type SetStateAction } from "react";
import { useAppContext } from "@/contexts/AppContext";
import { useAgentSession } from "@/hooks/useAgentSession";
import { useAgents } from "@/hooks/useAgents";
import { useEventNotifications } from "@/hooks/useEventNotifications";
import { useUrlSync } from "@/hooks/useUrlSync";
import { useConfigurationIssues } from "@/hooks/useConfigurationIssues";
import type { AgentConfig } from "@/api/types";
import { ChatView } from "@/components/chat/ChatView";
import { ModelsPanel } from "@/components/models/ModelsPanel";
import { CredentialsPanel } from "@/components/credentials/CredentialsPanel";
import { AgentsPanel } from "@/components/agents/AgentsPanel";
import { ProfilePanel } from "@/components/profile/ProfilePanel";
import { MCPPanel } from "@/components/mcp/MCPPanel";
import { ToolsPanel } from "@/components/tools/ToolsPanel";
import { ScheduledTasksPanel } from "@/components/scheduled-tasks/ScheduledTasksPanel";
import { BridgesPanel } from "@/components/bridges/BridgesPanel";
import { LogsPanel } from "@/components/logs/LogsPanel";
import { EnvVarsPanel } from "@/components/env/EnvVarsPanel";
import { SettingsPanel } from "@/components/settings/SettingsPanel";
import { isAdvancedSettingsSub } from "@/components/settings/settings-subs";
import { UnifiedMemoryPanel } from "@/components/memory/UnifiedMemoryPanel";
import { HeaderActivity } from "@/components/ui/HeaderActivity";
import { TopStatusBanners } from "@/components/ui/TopStatusBanners";
import { Toaster } from "@/components/ui/Toaster";
import { BootScreen } from "@/components/ui/BootScreen";
import { ScreenLock } from "@/components/setup/ScreenLock";
import { UnlockScreen } from "@/components/setup/UnlockScreen";
import { getAppName } from "@/lib/env/app-config";
import { clearUnreadForAgent, useUnreadCount } from "@/lib/ui/toasts";
import { MenuPanel } from "./MenuPanel";
import { DashboardPanel } from "@/components/dashboard/DashboardPanel";
import { AgentSwitcher } from "./AgentSwitcher";

const ADVANCED_TABS = new Set(["dashboard", "tasks", "tools", "memory", "bridges", "logs", "env"]);

type ShellState = ReturnType<typeof useAppContext>["state"];
type ShellDispatch = ReturnType<typeof useAppContext>["dispatch"];
type BooleanSetter = Dispatch<SetStateAction<boolean>>;

/**
 * Coordinates agent/thread selection, notification focus, and lock recovery.
 * Panels mount on first visit and retain state across tab switches; stable chat
 * callbacks prevent navigation or unread updates from restarting stream effects.
 */
export function AppShell() {
  const { state, dispatch } = useAppContext();
  const isFullMode = state.experienceMode === "full";
  useUrlSync();
  useConfigurationIssues();
  const { threadId, loading: sessionLoading, error: sessionError } = useAgentSession(
    state.activeAgentId,
    state.activeThreadId,
  );

  const [showMenu, setShowMenu] = useState(false);

  // Lazy-mount tabs on first visit, then keep them mounted via <Activity>; committing every
  // panel up front stalls the initial agents fetch on Safari (esp. iOS PWA).
  const [mountedTabs, setMountedTabs] = useState<Set<string>>(
    () => new Set([state.activeTab]),
  );
  useEffect(() => {
    setMountedTabs((prev) => prev.has(state.activeTab) ? prev : new Set(prev).add(state.activeTab));
  }, [state.activeTab]);

  useEffect(() => {
    if (!isFullMode && ADVANCED_TABS.has(state.activeTab)) {
      dispatch({ type: "SET_TAB", tab: "profile" });
    }
  }, [dispatch, isFullMode, state.activeTab]);

  // Redirect legacy deep link ?tab=harness → settings (harnesses now live under Settings).
  useEffect(() => {
    if (state.activeTab === "harness") {
      dispatch({ type: "SET_TAB", tab: "settings" });
      dispatch({ type: "SET_SELECTION", tab: "settings", itemId: "harness" });
    }
  }, [dispatch, state.activeTab]);

  const unreadCount = useUnreadCount();

  // Shared agent list for boot picker, menu, and notification titles.
  const { agents, loading: agentsLoading, error: agentsError, refresh: refreshAgents, update: updateAgent } = useAgents();
  const agentsLoaded = !agentsLoading;
  const agentsRef = useRef<AgentConfig[]>([]);
  agentsRef.current = agents;

  // Track current view so we can suppress notifications for the agent in focus.
  const stateRef = useRef(state);
  stateRef.current = state;

  // Stable callbacks: fresh identities cascade through ChatView's useSSE.attach and refetch messages.
  const onMessageSent = useCallback(() => { }, []);
  const onSelectAgent = useCallback((agentId: string) => {
    setShowMenu(false);
    dispatch({ type: "SET_AGENT", agentId });
    dispatch({ type: "SET_TAB", tab: "chat" });
  }, [dispatch]);

  useShellNotifications({ dispatch, state, unreadCount, showMenu, stateRef, agentsRef });

  const lock = useSessionLockRecovery({ agentsLoaded, agents, state, dispatch, stateRef, refreshAgents });

  return (
    // `--actual-vh` (iOS standalone shim in layout.tsx) corrects WebKit's short 100dvh; inline because
    // Tailwind arbitrary values choke on commas inside `var(...)`.
    <div
      className="app-shell flex flex-col text-fg overflow-hidden"
      style={{ height: "var(--actual-vh, 100dvh)" }}
    >
      <SessionGates lock={lock} agents={agents} agentsLoaded={agentsLoaded} agentsError={agentsError} onRetryAgents={refreshAgents} state={state} dispatch={dispatch} />
      <Toaster />
      {/* Spacer for the fixed glass header; omitted on chat so messages scroll behind it. */}
      {state.activeTab !== "chat" && (
        <div
          className="shrink-0"
          aria-hidden
          style={{ height: "calc(3rem + var(--app-safe-top) + var(--top-status-banner-height, 0px))" }}
        />
      )}
      <TopStatusBanners />
      <WorkspaceNavigation
        agents={agents}
        state={state}
        agentsLoading={agentsLoading}
        onSelectAgent={onSelectAgent}
        showMenu={showMenu}
        setShowMenu={setShowMenu}
        unreadCount={unreadCount}
      />
      <div
        data-testid="workspace-content"
        className="workspace-content mx-auto min-h-0 flex-1 relative w-full overflow-hidden"
      >
        <WorkspacePanels
          mountedTabs={mountedTabs}
          state={state}
          threadId={threadId}
          sessionLoading={sessionLoading}
          sessionError={sessionError}
          onMessageSent={onMessageSent}
          isFullMode={isFullMode}
        />
        {showMenu && (
          <div
            className="fixed left-0 right-0 bottom-0 bg-black/20 z-30 xl:hidden"
            style={{ top: "calc(3rem + var(--app-safe-top))" }}
            onClick={() => setShowMenu(false)}
          />
        )}

      </div>
      <MenuPanel
        open={showMenu}
        activeTab={state.activeTab}
        activeAgent={agents.find((agent) => agent.id === state.activeAgentId)}
        agentsLoading={agentsLoading}
        agentsError={agentsError}
        onUpdateAgent={updateAgent}
        onClose={() => setShowMenu(false)}
        onSetTab={(tab, item) => {
          dispatch({ type: "SET_TAB", tab });
          if (item !== undefined) {
            dispatch({ type: "SET_SELECTION", tab, itemId: item });
          } else if (tab === "settings" && isAdvancedSettingsSub(state.selectedItem.settings)) {
            // Settings is the everyday surface; an advanced destination is
            // reached from the Advanced menu instead.
            dispatch({ type: "SET_SELECTION", tab: "settings", itemId: "credentials" });
          }
        }}
      />
    </div>
  );
}

function useSessionLockRecovery({ agentsLoaded, agents, state, dispatch, stateRef, refreshAgents }: {
  agentsLoaded: boolean;
  agents: AgentConfig[];
  state: ShellState;
  dispatch: ShellDispatch;
  stateRef: RefObject<ShellState>;
  refreshAgents: () => Promise<void>;
}) {
  // Mid-session screen-lock (idle) and master-key (decrypt) overlays, signalled by 423 responses.
  const [screenLocked, setScreenLocked] = useState(false);
  const [masterKeyLocked, setMasterKeyLocked] = useState(false);
  const [postUnlockPreferredAgentId, setPostUnlockPreferredAgentId] = useState<string | null | undefined>(undefined);
  // Bumped after each unlock so BootScreen remounts and shows the agent picker again.
  const [bootSeq, setBootSeq] = useState(0);
  useEffect(() => {
    let cancelled = false;
    let timer: ReturnType<typeof setInterval> | null = null;

    function onScreenLocked() {
      if (!cancelled) setScreenLocked(true);
    }
    function onMasterKeyLocked() {
      if (!cancelled) setMasterKeyLocked(true);
    }
    window.addEventListener("jarela:screen-locked", onScreenLocked);
    window.addEventListener("jarela:master-key-locked", onMasterKeyLocked);

    // Poll every 30s so the overlay appears even when no request hit the 423.
    async function probe() {
      try {
        const res = await fetch("/api/v1/security/state");
        if (!res.ok) return;
        const body = (await res.json()) as { screen_locked?: boolean; state?: string };
        if (cancelled) return;
        if (body.state === "locked") setMasterKeyLocked(true);
        if (body.screen_locked === true) setScreenLocked(true);
      } catch (err) {
        // Network blip; retry next tick.
        if (process.env.NODE_ENV !== "production") {
          console.debug("[security/state] probe failed:", err);
        }
      }
    }
    void probe();
    timer = setInterval(probe, 30_000);

    return () => {
      cancelled = true;
      if (timer) clearInterval(timer);
      window.removeEventListener("jarela:screen-locked", onScreenLocked);
      window.removeEventListener("jarela:master-key-locked", onMasterKeyLocked);
    };
  }, []);

  // Rehydrate a usable active agent after unlock (423s may have emptied list state).
  useEffect(() => {
    if (postUnlockPreferredAgentId === undefined) return;
    if (!agentsLoaded) return;

    const preferred = postUnlockPreferredAgentId
      ? agents.find((a) => a.id === postUnlockPreferredAgentId) ?? null
      : null;
    const fallback = agents.find((a) => a.is_default) ?? agents[0] ?? null;
    const nextAgent = preferred ?? fallback;

    if (nextAgent && state.activeAgentId !== nextAgent.id) {
      dispatch({ type: "SET_AGENT", agentId: nextAgent.id });
    }
    setPostUnlockPreferredAgentId(undefined);
  }, [agents, agentsLoaded, dispatch, postUnlockPreferredAgentId, state.activeAgentId]);

  // Shared post-unlock landing for both unlock paths: clear the chat and remount BootScreen.
  const landOnAgentPicker = useCallback(() => {
    const preferredAgentId = stateRef.current.activeAgentId;
    dispatch({ type: "NEW_CHAT" });
    setBootSeq((n) => n + 1);
    setPostUnlockPreferredAgentId(preferredAgentId ?? null);
    void refreshAgents();
  }, [dispatch, refreshAgents, stateRef]);

  return { screenLocked, setScreenLocked, masterKeyLocked, setMasterKeyLocked, bootSeq, landOnAgentPicker };
}

function WorkspacePanels({ mountedTabs, state, threadId, sessionLoading, sessionError, onMessageSent, isFullMode }: {
  mountedTabs: Set<string>;
  state: ShellState;
  threadId: string | null;
  sessionLoading: boolean;
  sessionError: string | null;
  onMessageSent: () => void;
  isFullMode: boolean;
}) {
  return (<>
    {mountedTabs.has("chat") && (
      <Activity mode={state.activeTab === "chat" ? "visible" : "hidden"}>
        <ChatView
          key={state.activeAgentId ?? "no-agent"}
          threadId={threadId}
          agentId={state.activeAgentId}
          sessionLoading={sessionLoading}
          sessionError={sessionError}
          onMessageSent={onMessageSent}
        />
      </Activity>
    )}
    {WORKSPACE_PANELS.filter(({ tab, fullOnly }) =>
      mountedTabs.has(tab) && (!fullOnly || isFullMode),
    ).map(({ tab, Panel, inset }) => (
      <Activity key={tab} mode={state.activeTab === tab ? "visible" : "hidden"}>
        {inset ? <div className="workspace-panel h-full"><Panel /></div> : <Panel />}
      </Activity>
    ))}
  </>);
}

const WORKSPACE_PANELS: Array<{ tab: string; Panel: React.ComponentType; fullOnly?: boolean; inset?: boolean }> = [
  { tab: "dashboard", Panel: DashboardPanel },
  { tab: "agents", Panel: AgentsPanel },
  { tab: "memory", Panel: UnifiedMemoryPanel, fullOnly: true },
  { tab: "models", Panel: ModelsPanel, inset: true },
  { tab: "credentials", Panel: CredentialsPanel, inset: true },
  { tab: "mcp", Panel: MCPPanel },
  { tab: "tools", Panel: ToolsPanel },
  { tab: "tasks", Panel: ScheduledTasksPanel },
  { tab: "bridges", Panel: BridgesPanel, fullOnly: true },
  { tab: "profile", Panel: ProfilePanel },
  { tab: "logs", Panel: LogsPanel, fullOnly: true, inset: true },
  { tab: "env", Panel: EnvVarsPanel, fullOnly: true, inset: true },
  { tab: "settings", Panel: SettingsPanel },
];

function WorkspaceNavigation({ agents, state, agentsLoading, onSelectAgent, showMenu, setShowMenu, unreadCount }: {
  agents: AgentConfig[];
  state: ShellState;
  agentsLoading: boolean;
  onSelectAgent: (agentId: string) => void;
  showMenu: boolean;
  setShowMenu: BooleanSetter;
  unreadCount: number;
}) {
  return (<>
    <header
      className="glass app-header fixed top-0 left-0 right-0 z-40 flex items-center px-4 border-b border-border/60"
      style={{
        paddingTop: "var(--app-safe-top)",
        paddingLeft: "calc(env(safe-area-inset-left) + var(--workspace-gutter))",
        paddingRight: "calc(env(safe-area-inset-right) + var(--workspace-gutter))",
        height: "calc(3rem + var(--app-safe-top))",
      }}
    >
      <AgentSwitcher
        agents={agents}
        activeAgentId={state.activeAgentId}
        loading={agentsLoading}
        onSelect={onSelectAgent}
      />
      <HeaderActivity />
      <button
        aria-label="Menu"
        aria-expanded={showMenu}
        aria-controls="main-navigation"
        onClick={() => { setShowMenu((v) => !v); }}
        className={`control-tap ml-auto relative shrink-0 p-2.5 rounded transition-colors xl:hidden ${showMenu ? "text-fg bg-surface-3" : "text-fg-faint hover:text-fg-muted hover:bg-surface-3/50"}`}
        title={unreadCount > 0 ? `${unreadCount} new ${unreadCount === 1 ? "alert" : "alerts"}` : "Menu"}
      >
        <Menu size={21} />
        {unreadCount > 0 && (
          <span className="absolute top-1 right-1 min-w-[14px] h-[14px] px-1 rounded-full bg-rose-500 border border-surface-2 text-[9px] font-bold text-white flex items-center justify-center leading-none animate-pulse">
            {unreadCount > 9 ? "9+" : unreadCount}
          </span>
        )}
      </button>
    </header>
    <aside
      aria-label="Agents"
      className="glass fixed bottom-0 left-0 z-40 hidden w-[var(--workspace-agents-width)] border-r border-border/60 pb-safe 2xl:block"
      style={{ top: "calc(3rem + var(--app-safe-top))" }}
    >
      <AgentSwitcher
        layout="sidebar"
        agents={agents}
        activeAgentId={state.activeAgentId}
        loading={agentsLoading}
        onSelect={onSelectAgent}
      />
    </aside>

</>);
}

function useShellNotifications({ dispatch, state, unreadCount, showMenu, stateRef, agentsRef }: {
  dispatch: ShellDispatch;
  state: ShellState;
  unreadCount: number;
  showMenu: boolean;
  stateRef: RefObject<ShellState>;
  agentsRef: RefObject<AgentConfig[]>;
}) {
  // OS notification click: focus the originating thread when known, else the agent's chat.
  useEffect(() => {
    function handler(e: Event) {
      const detail = (e as CustomEvent<{ agentId?: string; threadId?: string | null }>).detail;
      if (!detail?.agentId) return;
      if (detail.threadId) {
        dispatch({ type: "SELECT_THREAD", threadId: detail.threadId, agentId: detail.agentId });
      } else {
        dispatch({ type: "SET_AGENT", agentId: detail.agentId });
        dispatch({ type: "SET_TAB", tab: "chat" });
      }
    }
    window.addEventListener("jarela:focus-agent", handler);
    return () => window.removeEventListener("jarela:focus-agent", handler);
  }, [dispatch]);

  // Viewing an agent's chat drains that agent's unread bucket.
  useEffect(() => {
    if (state.activeTab === "chat") {
      clearUnreadForAgent(state.activeAgentId ?? null);
    }
  }, [state.activeTab, state.activeAgentId, unreadCount]);

  // Opening the menu shows global alerts, so it drains the agent-less bucket.
  useEffect(() => {
    if (!showMenu) return;
    clearUnreadForAgent(null);
  }, [showMenu]);

  useEventNotifications({
    shouldNotify: (ev) => {
      // Scheduled task firings always notify; the ping is the point.
      if (ev.type === "task_completed") return true;
      // Other runs notify unless the focused app is showing that agent's chat.
      const pwaUnfocused =
        typeof document !== "undefined" &&
        (document.hidden || !document.hasFocus());

      const evAgentId = ev.agent_id;
      const onSameAgentChat =
        stateRef.current.activeTab === "chat" &&
        evAgentId !== null &&
        evAgentId === stateRef.current.activeAgentId;

      return pwaUnfocused || !onSameAgentChat;
    },
    resolveAgentName: (agentId) => (agentId ? agentsRef.current.find((x) => x.id === agentId)?.name : undefined) ?? getAppName(),
    resolveAgentIcon: (agentId) => (agentId ? agentsRef.current.find((x) => x.id === agentId)?.icon ?? null : null),
  });
}

function SessionGates({ lock, agents, agentsLoaded, agentsError, onRetryAgents, state, dispatch }: {
  lock: ReturnType<typeof useSessionLockRecovery>;
  agents: AgentConfig[];
  agentsLoaded: boolean;
  agentsError: string | null;
  onRetryAgents: () => Promise<void>;
  state: ShellState;
  dispatch: ShellDispatch;
}) {
  const { bootSeq, screenLocked, masterKeyLocked, landOnAgentPicker, setScreenLocked, setMasterKeyLocked } = lock;
  return (<>
    <BootScreen
      key={bootSeq}
      agents={agents}
      agentsLoaded={agentsLoaded}
      agentsError={agentsError}
      onRetryAgents={() => { void onRetryAgents(); }}
      activeAgentId={state.activeAgentId}
      preferredThreadId={state.activeThreadId}
      onPickAgent={(id, threadId) => {
        if (threadId) {
          dispatch({ type: "SELECT_THREAD", threadId, agentId: id });
        } else {
          dispatch({ type: "SET_AGENT", agentId: id });
        }
        dispatch({ type: "SET_TAB", tab: "chat" });
      }}
      onCreateAgent={() => dispatch({ type: "SET_TAB", tab: "agents" })}
      suppressed={state.activeTab !== "chat"}
    />
    {screenLocked && !masterKeyLocked && (
      <ScreenLock
        onUnlock={() => {
          landOnAgentPicker();
          setScreenLocked(false);
        }}
      />
    )}
    {masterKeyLocked && (
      // Master key re-locked mid-session; decrypt also clears the screen lock server-side.
      <UnlockScreen
        onUnlock={() => {
          landOnAgentPicker();
          setMasterKeyLocked(false);
          if (screenLocked) setScreenLocked(false);
        }}
      />
    )}

  </>);
}
