import { handleBrowserForeground } from "@/lib/api/browser-control";

/** @public-internal — record (POST) or retract (DELETE) the page in view (ADR-0082). Metadata only, loopback only. */
export const POST = handleBrowserForeground;
export const DELETE = handleBrowserForeground;
