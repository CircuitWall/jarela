import { handleBrowserTabs } from "@/lib/api/browser-control";

/** @public-internal — sanitized tab inventory; page content stays behind explicit tools. Loopback only. */
export const GET = handleBrowserTabs;
