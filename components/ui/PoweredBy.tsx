"use client";

// Non-removable upstream attribution: UPSTREAM_NAME / UPSTREAM_URL are deliberately hardcoded, unlike
// the overridable branding in lib/env/app-config.ts and getAppIssueUrl().

import { getAppName, UPSTREAM_NAME, UPSTREAM_URL } from "@/lib/env/app-config";

export function PoweredBy({ className = "" }: { className?: string }) {
  // Upstream builds already say "Jarela"; only renamed overlays get the credit line.
  if (getAppName() === UPSTREAM_NAME) return null;

  return (
    <a
      href={UPSTREAM_URL}
      target="_blank"
      rel="noreferrer noopener"
      className={`text-[11px] text-fg-faint/70 hover:text-fg-subtle transition-colors ${className}`}
    >
      Powered by {UPSTREAM_NAME}
    </a>
  );
}
