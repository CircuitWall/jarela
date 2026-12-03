import { handleBrowserRetry } from "@/lib/api/browser-control";

/** @public-internal — retry a retry-eligible command (never ones needing stored form values). Loopback only. */
export const POST = handleBrowserRetry;
