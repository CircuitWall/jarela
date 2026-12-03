"use client";
import { Info, Plus } from "lucide-react";
import type { ReactNode } from "react";

export function StepTips({ title, footer, children }: { title: string; footer: string; children: ReactNode }) {
  return (
    <div className="flex items-start gap-2 rounded-xl border border-accent/30 bg-accent/5 px-3 py-2.5 text-xs text-fg">
      <Info size={14} className="mt-0.5 shrink-0 text-accent" />
      <div className="leading-relaxed">
        <p className="font-medium">{title}</p>
        <ul className="mt-1 space-y-0.5 text-fg-subtle">{children}</ul>
        <p className="mt-1 text-fg-subtle">{footer}</p>
      </div>
    </div>
  );
}

export function CreateFirstButton({ label, hint, onClick }: { label: string; hint: string; onClick: () => void }) {
  return (
    <button
      type="button"
      onClick={onClick}
      className="flex w-full flex-col items-center justify-center gap-1.5 rounded-xl border-2 border-dashed border-border bg-surface-3/40 px-4 py-10 text-sm text-fg-subtle transition-colors hover:border-accent/60 hover:bg-accent/5 hover:text-fg"
    >
      <Plus size={20} />
      <span className="font-medium">{label}</span>
      <span className="text-[11px] text-fg-faint">{hint}</span>
    </button>
  );
}

export function AddAnotherButton({ label, onClick }: { label: string; onClick: () => void }) {
  return (
    <button
      type="button"
      onClick={onClick}
      className="flex w-full items-center justify-center gap-2 rounded-xl border border-dashed border-border bg-surface-3/40 px-4 py-2.5 text-xs text-fg-subtle transition-colors hover:border-fg-faint hover:text-fg"
    >
      <Plus size={14} /> {label}
    </button>
  );
}

export function RowIconButton({ title, hoverClass, onClick, children }: {
  title: string;
  hoverClass: string;
  onClick: () => void;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      onClick={(e) => { e.stopPropagation(); onClick(); }}
      className={`p-1 text-fg-subtle transition-colors ${hoverClass}`}
      title={title}
    >
      {children}
    </button>
  );
}
