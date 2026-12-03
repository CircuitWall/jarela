"use client";

export function MetricCard({ label, value, icon }: { label: string; value: string; icon?: React.ReactNode }) {
  return (
    <div className="rounded-xl bg-[var(--bg-secondary)]/70 px-3 py-3">
      <p className="text-[10px] uppercase tracking-[0.12em] text-[var(--text-secondary)] inline-flex items-center gap-1.5">
        {icon ? <span className="text-[var(--text-secondary)]">{icon}</span> : null}
        {label}
      </p>
      <p className="mt-1 text-lg font-semibold text-[var(--text-primary)] leading-tight">{value}</p>
    </div>
  );
}

export function InsightChip({ label, value, hint, icon }: { label: string; value: string; hint: string; icon?: React.ReactNode }) {
  return (
    <div className="rounded-xl bg-[var(--bg-secondary)]/55 px-3 py-2.5">
      <div className="text-[10px] uppercase tracking-[0.12em] text-[var(--text-secondary)] inline-flex items-center gap-1">
        {icon}
        {label}
      </div>
      <div className="mt-1 text-base font-semibold text-[var(--text-primary)]">{value}</div>
      <div className="mt-0.5 text-[11px] text-[var(--text-secondary)]">{hint}</div>
    </div>
  );
}

export const FILTER_CLASS = "rounded-md border border-[var(--border)] bg-[var(--bg-primary)] px-2 py-1 text-xs text-[var(--text-primary)]";
const OPTION_STYLE = { color: "var(--text-primary)", backgroundColor: "var(--bg-secondary)" };

export function FilterSelect({ value, onChange, options }: {
  value: string;
  onChange: (value: string) => void;
  options: ReadonlyArray<{ value: string; label: string }>;
}) {
  return (
    <select
      value={value}
      onChange={(e) => onChange(e.target.value)}
      className={FILTER_CLASS}
      style={{ color: "var(--text-primary)", backgroundColor: "var(--bg-primary)" }}
    >
      {options.map((opt) => <option key={opt.value} value={opt.value} style={OPTION_STYLE}>{opt.label}</option>)}
    </select>
  );
}
