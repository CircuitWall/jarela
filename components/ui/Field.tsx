import type { ReactNode } from "react";

/** A titled form control. The label wraps the control, so clicking the title focuses it. */
export function Field({ label, children, className }: { label: ReactNode; children: ReactNode; className?: string }) {
  return (
    <label className={`block${className ? ` ${className}` : ""}`}>
      <span className="text-xs text-fg-subtle mb-1 block">{label}</span>
      {children}
    </label>
  );
}
