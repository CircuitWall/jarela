"use client";

import type { AnchorHTMLAttributes, ReactNode } from "react";
import type { Components } from "react-markdown";
import { parseHref } from "@/lib/ui/navigate";

export type MarkdownAnchorProps = AnchorHTMLAttributes<HTMLAnchorElement> & {
  /** react-markdown's AST node; stripped before the props reach the DOM. */
  node?: unknown;
};

// External markdown links open in a new window; in-app links and actions keep their own handling.
export function MarkdownAnchor({ href, children, ...rest }: MarkdownAnchorProps): ReactNode {
  if (!href) return children;
  const anchorProps = { ...rest };
  delete anchorProps.node;
  const external = parseHref(href).external;
  return (
    <a
      {...anchorProps}
      href={href}
      target={external ? "_blank" : undefined}
      rel={external ? "noopener noreferrer" : undefined}
    >
      {children}
    </a>
  );
}

/** Components map for plain markdown surfaces (recaps, previews). */
export const MARKDOWN_COMPONENTS: Components = { a: MarkdownAnchor };
