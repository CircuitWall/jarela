"use client";

// Running version badge, read from /api/v1/update so it matches the update banner.

import { useEffect, useState } from "react";

type UpdateInfo = { current?: string };

export function VersionTag({ className = "" }: { className?: string }) {
  const [version, setVersion] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    fetch("/api/v1/update")
      .then((r) => (r.ok ? r.json() : null))
      .then((j: UpdateInfo | null) => {
        if (cancelled) return;
        if (j?.current) setVersion(j.current);
      })
      .catch(() => { /* best-effort */ });
    return () => { cancelled = true; };
  }, []);

  if (!version) return null;
  return (
    <span className={`text-[11px] text-fg-faint/70 tabular-nums select-none ${className}`}>
      v{version}
    </span>
  );
}
