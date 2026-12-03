"use client";
import { useActivity } from "@/lib/ui/loading";
import { CountdownRing } from "./CountdownRing";

// The single sticky live-status summary for the running agent; null when nothing is in flight.
export function HeaderActivity() {
  const { label, inflightTools } = useActivity();
  if (!label) return null;
  return (
    <span
      role="status"
      aria-live="polite"
      className="ml-1 inline-flex items-center gap-1.5 text-xs text-fg-faint truncate max-w-[14rem]"
    >
      <CountdownRing inflightToolCount={inflightTools} />
      <span className="truncate">{label}</span>
    </span>
  );
}
