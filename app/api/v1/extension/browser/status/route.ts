import { handleBrowserStatus } from "@/lib/api/browser-control";

/** @public-internal — extension connectivity probe so browser tools fail fast when offline. Loopback only. */
export const GET = handleBrowserStatus;
