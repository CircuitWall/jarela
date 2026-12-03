"use client";

import { ChevronRight } from "lucide-react";

export interface CollapseChevronProps {
  open: boolean;
  size?: number;
  className?: string;
  "aria-hidden"?: boolean;
}

/** Decorative chevron that rotates when `open`; the trigger owns aria-expanded. */
export function CollapseChevron({
  open,
  size = 11,
  className,
  "aria-hidden": ariaHidden = true,
}: CollapseChevronProps) {
  const composed = [
    "shrink-0 transition-transform",
    open ? "rotate-90" : "",
    className ?? "",
  ]
    .filter(Boolean)
    .join(" ");
  return <ChevronRight size={size} className={composed} aria-hidden={ariaHidden} />;
}
