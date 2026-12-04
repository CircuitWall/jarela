"use client";

import { Button } from "@/components/ui/Button";
interface ToolSettingsActionRowProps {
  onSave: () => void;
  saving: boolean;
  saveLabel?: string;
  savingLabel?: string;
  hint?: string;
  onReset?: () => void;
  resetLabel?: string;
  resetDisabled?: boolean;
}

export function ToolSettingsActionRow({
  onSave,
  saving,
  saveLabel = "Save",
  savingLabel = "Saving...",
  hint,
  onReset,
  resetLabel = "Reset",
  resetDisabled,
}: ToolSettingsActionRowProps) {
  return (
    <div className="flex items-center gap-2 pt-1">
      <Button variant="primary" size="sm" onClick={onSave} disabled={saving}>
        {saving ? savingLabel : saveLabel}
      </Button>
      {onReset && (
        <Button variant="secondary" size="sm" onClick={onReset} disabled={saving || !!resetDisabled}>
          {resetLabel}
        </Button>
      )}
      {hint && <span className="text-[11px] text-fg-faint">{hint}</span>}
    </div>
  );
}
