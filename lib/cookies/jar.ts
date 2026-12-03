// Narrow cookie read surface for HTTP tools, so they never reach into
// lib/stores/allowed-sites directly. getCookieHeaderForUrl also bumps the
// matched row's last_used_at.

export {
  getCookieHeaderForUrl,
  isHostAllowed,
} from "@/lib/stores/allowed-sites";
