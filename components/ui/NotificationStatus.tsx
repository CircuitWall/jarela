"use client";
import type { ReactNode } from "react";
import { Bell, BellOff, Smartphone } from "lucide-react";
import { Button } from "@/components/ui/Button";
import { InlineMessage } from "@/components/ui/InlineMessage";
import { usePushNotifications } from "@/hooks/usePushNotifications";

const ROW_CLASS =
  "control-tap flex min-h-11 w-full min-w-0 items-center gap-3 rounded-xl px-3 py-2.5 text-left text-fg-muted";

function RowText({ title, description }: { title: string; description: string }) {
  return (
    <span className="min-w-0 flex-1">
      <span className="block text-sm font-medium">{title}</span>
      <span className="block text-xs leading-relaxed text-fg-faint break-words">{description}</span>
    </span>
  );
}

function StatusRow({
  icon,
  title,
  description,
  error,
}: {
  icon: ReactNode;
  title: string;
  description: string;
  error?: string | null;
}) {
  return (
    <>
      <div role="status" className={ROW_CLASS}>
        <span className="shrink-0 text-fg-faint" aria-hidden="true">
          {icon}
        </span>
        <RowText title={title} description={description} />
      </div>
      {error ? (
        <InlineMessage tone="error" className="px-3 break-words">
          {error}
        </InlineMessage>
      ) : null}
    </>
  );
}

function ErrorRow({ message, busy, onRetry }: { message: string; busy: boolean; onRetry: () => void }) {
  return (
    <div className={ROW_CLASS}>
      <span className="shrink-0 text-fg-faint" aria-hidden="true">
        <BellOff size={17} />
      </span>
      <div className="min-w-0 flex-1">
        <span className="block text-sm font-medium">System alerts need attention</span>
        <InlineMessage tone="error" className="mt-0.5 break-words">
          {message}
        </InlineMessage>
      </div>
      <Button
        variant="secondary"
        size="sm"
        className="shrink-0 min-h-11"
        disabled={busy}
        aria-busy={busy || undefined}
        onClick={onRetry}
      >
        Retry
      </Button>
    </div>
  );
}

export function NotificationStatus() {
  const { state, commands } = usePushNotifications();

  if (state.requiresInstall) {
    return (
      <StatusRow
        icon={<Smartphone size={17} />}
        title="Add Jarela to your Home Screen"
        description={"System alerts require the installed app. Tap Share → Add to Home Screen, then return here to enable them."}
        error={state.error}
      />
    );
  }

  if (state.permission === "unsupported") return null;

  if (state.permission === "denied") {
    return (
      <StatusRow
        icon={<BellOff size={17} />}
        title="System alerts are blocked"
        description="Allow notifications in browser site settings."
        error={state.error}
      />
    );
  }

  if (state.permission === "granted") {
    if (!state.error) return null;
    return <ErrorRow message={state.error} busy={state.busy} onRetry={() => void commands.refresh()} />;
  }

  const description = state.backgroundSupported
    ? "Get alerts when Jarela isn't focused."
    : "Get alerts while Jarela is open.";
  const actionRowClassName = `${ROW_CLASS} hover:bg-surface-3/60 hover:text-fg focus-visible:outline-2 focus-visible:outline-accent disabled:opacity-50 disabled:cursor-not-allowed`;

  return (
    <>
      <button
        type="button"
        aria-label="Enable system alerts"
        aria-busy={state.busy || undefined}
        disabled={state.busy}
        onClick={() => void commands.enable()}
        className={actionRowClassName}
      >
        <span className="shrink-0 text-fg-faint" aria-hidden="true">
          <Bell size={17} />
        </span>
        <RowText title="Enable system alerts" description={description} />
      </button>
      {state.error ? (
        <InlineMessage tone="error" className="px-3 break-words">
          {state.error}
        </InlineMessage>
      ) : null}
    </>
  );
}
