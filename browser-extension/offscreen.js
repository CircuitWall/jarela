import { applyBrand } from "./lib/brand.mjs";

applyBrand();

// Holds a long-lived port so MV3 doesn't idle-kill the service worker
// between long-poll iterations. After Chrome's hard 5-minute recycle the
// port drops and reconnecting respawns the worker within milliseconds.

const PORT_NAME = "jarela-keepalive";
const RECONNECT_DELAY_MS = 500;

function connect() {
  let port;
  try {
    port = chrome.runtime.connect({ name: PORT_NAME });
  } catch {
    setTimeout(connect, RECONNECT_DELAY_MS);
    return;
  }
  port.onDisconnect.addListener(() => setTimeout(connect, RECONNECT_DELAY_MS));
}

connect();
