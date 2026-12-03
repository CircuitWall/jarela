"use client";

import { X } from "lucide-react";
import { useEffect, useRef, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { useEscapeKey } from "@/hooks/useEscapeKey";

// Shared modal shell: Esc-to-close, scroll lock, backdrop and z-index ladder.
// Backdrop, Escape, X and Cancel are one "request close" (editors guard it via hooks/useDismissGuard).
// Only the topmost dialog reacts to Escape; a backdrop close needs press and release on the backdrop.
// align="top" grows with content (long forms); align="center" caps the card and scrolls the body.

const SIZE = {
  sm: "max-w-md",
  md: "max-w-lg",
  lg: "max-w-xl",
  xl: "max-w-2xl",
  full: "max-w-[min(96vw,1400px)]",
} as const;

const LEVEL = {
  default: "z-50",
  elevated: "z-[60]",
  topmost: "z-[70]",
} as const;

export interface DialogProps {
  open: boolean;
  onClose: () => void;
  title?: ReactNode;
  /** Content rendered before the title in the header (e.g. back button). */
  titlePrefix?: ReactNode;
  children: ReactNode;
  /** Rendered outside the scrollable body so it stays fixed above the fold. */
  footer?: ReactNode;
  size?: keyof typeof SIZE;
  align?: "top" | "center";
  /** Stack the dialog above existing dialogs (e.g. confirm-on-top-of-edit). */
  level?: keyof typeof LEVEL;
  /** Close when the backdrop is clicked. Default true. */
  dismissOnBackdrop?: boolean;
  /** Close when Escape is pressed. Default true. */
  dismissOnEscape?: boolean;
  /** Show the X button in the header. Default true when a title is given. */
  showClose?: boolean;
  /** Apply default body padding/spacing wrapper. Default true. */
  padded?: boolean;
  /** Render edge-to-edge at viewport size (used for immersive previews). */
  fitViewport?: boolean;
}

const openStack: symbol[] = [];

export function Dialog({
  open, onClose, title, titlePrefix, children, footer, size = "md", align = "top", level = "default",
  dismissOnBackdrop = true, dismissOnEscape = true, showClose, padded = true, fitViewport = false,
}: DialogProps) {
  const idRef = useRef(Symbol("dialog"));
  const pressedBackdrop = useRef(false);

  useEffect(() => {
    if (!open) return;
    const id = idRef.current;
    openStack.push(id);
    return () => {
      const i = openStack.indexOf(id);
      if (i >= 0) openStack.splice(i, 1);
    };
  }, [open]);

  useEscapeKey(() => {
    if (openStack[openStack.length - 1] === idRef.current) onClose();
  }, open && dismissOnEscape);

  useEffect(() => {
    if (!open) return;
    const prev = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      document.body.style.overflow = prev;
    };
  }, [open]);

  if (!open) return null;

  const showHeader = title !== undefined || titlePrefix !== undefined;
  const renderClose = showClose ?? showHeader;

  const overlayCls = `fixed inset-0 box-border bg-black/60 flex justify-center ${fitViewport ? "p-0" : "p-2 sm:p-4"} ${LEVEL[level]} ${
    fitViewport ? "items-stretch" : align === "top" ? "items-start" : "items-center"}`;
  // Header and footer stay pinned and only the body scrolls, so Save/Cancel are always reachable.
  const cardCls = fitViewport
    ? "bg-surface-2 w-full h-full max-w-full max-h-full shadow-xl flex flex-col rounded-none border-0"
    : `bg-surface-2 border border-border rounded-2xl w-full shadow-xl flex flex-col max-h-full ${SIZE[size]}`;
  const inset = (side: string) => (fitViewport ? `env(safe-area-inset-${side})` : `max(0.5rem, env(safe-area-inset-${side}))`);

  return createPortal(
    <div
      className={overlayCls}
      style={{ paddingTop: inset("top"), paddingRight: inset("right"), paddingBottom: inset("bottom"), paddingLeft: inset("left") }}
      role="presentation"
      onMouseDown={(e) => { pressedBackdrop.current = e.target === e.currentTarget; }}
      onClick={(e) => {
        const intended = pressedBackdrop.current && e.target === e.currentTarget;
        pressedBackdrop.current = false;
        if (dismissOnBackdrop && intended) onClose();
      }}
    >
      <div className={cardCls} role="dialog" aria-modal="true">
        {(showHeader || renderClose) && (
          <div className="flex items-center gap-2 px-4 py-3 border-b border-border shrink-0">
            {titlePrefix}
            {title !== undefined && (
              <h3 className="text-sm font-semibold text-fg flex-1 truncate">{title}</h3>
            )}
            {renderClose && (
              <button
                type="button"
                onClick={onClose}
                className={`shrink-0 min-h-9 min-w-9 inline-flex items-center justify-center text-fg-subtle hover:text-fg transition-colors${showHeader ? "" : " ml-auto"}`}
                aria-label="Close"
              >
                <X size={16} />
              </button>
            )}
          </div>
        )}
        <div className={`flex-1 min-h-0 overflow-y-auto ${padded ? "p-4 space-y-3" : ""}`}>
          {children}
        </div>
        {footer && (
          <div className="shrink-0 border-t border-border pt-3 bg-surface-2 rounded-b-2xl">{footer}</div>
        )}
      </div>
    </div>,
    document.body,
  );
}
