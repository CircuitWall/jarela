"use client";
import { Download, Share } from "lucide-react";
import { usePwaInstall } from "@/hooks/usePwaInstall";

const ROW_CLASS =
  "control-tap flex min-h-11 w-full min-w-0 items-center gap-3 rounded-xl px-3 py-2.5 text-left text-fg-muted";

export function InstallAppStatus() {
  const { state, commands } = usePwaInstall();

  if (state.installed || state.isStandalone || state.platform === "other") return null;

  if (state.platform === "ios-safari") {
    return (
      <div role="status" className={ROW_CLASS}>
        <span className="shrink-0 text-fg-faint" aria-hidden="true">
          <Share size={17} />
        </span>
        <span className="min-w-0 flex-1">
          <span className="block text-sm font-medium">Add to Home Screen</span>
          <span className="block text-xs leading-relaxed text-fg-faint break-words">
            {"Tap Share → Add to Home Screen in Safari to install Jarela."}
          </span>
        </span>
      </div>
    );
  }

  if (state.canPrompt) {
    return (
      <button
        type="button"
        aria-label="Install Jarela app"
        onClick={() => void commands.promptInstall()}
        className={`${ROW_CLASS} hover:bg-surface-3/60 hover:text-fg focus-visible:outline-2 focus-visible:outline-accent`}
      >
        <span className="shrink-0 text-fg-faint" aria-hidden="true">
          <Download size={17} />
        </span>
        <span className="min-w-0 flex-1">
          <span className="block text-sm font-medium">Install Jarela app</span>
          <span className="block text-xs leading-relaxed text-fg-faint break-words">
            {"Install Jarela for a full-screen window and quick access from your dock or taskbar."}
          </span>
        </span>
      </button>
    );
  }

  return (
    <div role="status" className={ROW_CLASS}>
      <span className="shrink-0 text-fg-faint" aria-hidden="true">
        <Download size={17} />
      </span>
      <span className="min-w-0 flex-1">
        <span className="block text-sm font-medium">Install Jarela app</span>
        <span className="block text-xs leading-relaxed text-fg-faint break-words">
          {"Use your browser's install option in the address bar or menu."}
        </span>
      </span>
    </div>
  );
}
