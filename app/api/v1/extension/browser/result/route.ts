import { handleBrowserResult } from "@/lib/api/browser-control";

/** @public-internal — the extension posts a polled command's outcome. Loopback only. */
export const POST = handleBrowserResult;
