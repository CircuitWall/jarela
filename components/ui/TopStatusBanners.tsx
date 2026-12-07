"use client";

import { useEffect, useRef } from "react";
import { BuildMismatchBanner } from "@/components/ui/BuildMismatchBanner";
import { CryptoFallbackBanner } from "@/components/ui/CryptoFallbackBanner";
import { ServerStatus } from "@/components/ui/ServerStatus";
import { UpdateAvailableBanner } from "@/components/ui/UpdateAvailableBanner";

export function TopStatusBanners() {
  const contentRef = useRef<HTMLDivElement>(null);

  // Reserve the overlay's height above non-chat workspace panels so a fixed
  // banner cannot cover tab strips or panel headers. Chat deliberately keeps
  // its scroll-behind behavior.
  useEffect(() => {
    const content = contentRef.current;
    const container = content?.parentElement;
    if (!content || !container) return;
    const update = () => {
      const height = content.offsetHeight > 0 ? container.offsetHeight : 0;
      document.documentElement.style.setProperty("--top-status-banner-height", `${height}px`);
    };
    update();
    const ro = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(update);
    ro?.observe(content);
    return () => {
      ro?.disconnect();
      document.documentElement.style.removeProperty("--top-status-banner-height");
    };
  }, []);

  return (
    <div
      data-testid="top-status-banners"
      className="fixed left-0 right-0 xl:right-[var(--workspace-navigation-width)] 2xl:left-[var(--workspace-agents-width)] z-[45] px-3 pt-2 pointer-events-none"
      style={{ top: "calc(3rem + var(--app-safe-top))" }}
    >
      <div ref={contentRef} className="mx-auto max-w-4xl flex flex-col gap-2">
        <CryptoFallbackBanner />
        <BuildMismatchBanner />
        <UpdateAvailableBanner />
        <ServerStatus />
      </div>
    </div>
  );
}
