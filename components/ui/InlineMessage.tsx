import type { HTMLAttributes } from "react";

const TONES = {
  error: { role: "alert", cls: "text-red-700 dark:text-red-400" },
  warn: { role: "status", cls: "text-amber-700 dark:text-amber-400" },
  success: { role: "status", cls: "text-emerald-700 dark:text-emerald-400" },
  muted: { role: "status", cls: "text-fg-muted" },
} as const;

export type InlineMessageTone = keyof typeof TONES;

/** One-line feedback under a control or in a section. Errors are announced as alerts, the rest politely. */
export function InlineMessage({ tone = "muted", className, children, ...rest }: HTMLAttributes<HTMLParagraphElement> & { tone?: InlineMessageTone }) {
  const t = TONES[tone];
  return (
    <p role={t.role} className={`text-xs ${t.cls}${className ? ` ${className}` : ""}`} {...rest}>
      {children}
    </p>
  );
}
