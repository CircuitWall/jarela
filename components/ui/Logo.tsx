"use client";

import type { ImgHTMLAttributes } from "react";
import { getAppLogoLight, getAppLogoDark } from "@/lib/env/app-config";

type LogoProps = Omit<ImgHTMLAttributes<HTMLImageElement>, "src" | "alt"> & {
  alt?: string;
};

// Theme-aware mark: both variants render and `dark:` (via ThemeContext's data-theme) picks one.
export function Logo({ alt = "", className = "", ...rest }: LogoProps) {
  return (
    <>
      {/* eslint-disable-next-line @next/next/no-img-element */}
      <img
        src={getAppLogoLight()}
        alt={alt}
        className={`${className} block dark:hidden`}
        {...rest}
      />
      {/* eslint-disable-next-line @next/next/no-img-element */}
      <img
        src={getAppLogoDark()}
        alt=""
        aria-hidden
        className={`${className} hidden dark:block`}
        {...rest}
      />
    </>
  );
}
