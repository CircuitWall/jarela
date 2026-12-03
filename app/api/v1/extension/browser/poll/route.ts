import { handleBrowserPoll } from "@/lib/api/browser-control";

/** @public-internal — the extension long-polls for agent browser commands. Loopback only. */
export const POST = handleBrowserPoll;
export const GET = handleBrowserPoll;
