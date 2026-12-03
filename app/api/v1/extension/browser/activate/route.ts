import { handleBrowserActivate } from "@/lib/api/browser-control";

/** @public-internal — focus a tab by id via the local extension; never reads page contents. Loopback only. */
export const POST = handleBrowserActivate;
