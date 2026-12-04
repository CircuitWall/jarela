"use client";

import { forwardRef, type InputHTMLAttributes, type ReactNode } from "react";

export interface CheckboxProps extends Omit<InputHTMLAttributes<HTMLInputElement>, "type" | "children"> {
  children?: ReactNode;
  /** `start` keeps the box on the first line of a multi-line label. */
  align?: "center" | "start";
}

/** A labelled checkbox. `className` styles the surrounding label (layout only). */
export const Checkbox = forwardRef<HTMLInputElement, CheckboxProps>(function Checkbox(
  { children, align = "center", className, ...rest },
  ref,
) {
  const alignClass = align === "start" ? "items-start" : "items-center";
  return (
    <label className={`flex ${alignClass} gap-2 cursor-pointer select-none text-xs text-fg-muted${className ? ` ${className}` : ""}`}>
      <input
        ref={ref}
        type="checkbox"
        className={`rounded border-border accent-accent${align === "start" ? " mt-0.5" : ""}`}
        {...rest}
      />
      {children}
    </label>
  );
});
