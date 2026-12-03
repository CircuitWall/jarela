// Per-project Codex session id for `codex_delegate`. Follow-up calls resume
// the same local Codex conversation rather than rebuilding context each time.

import { delegateSessionStore } from "./delegate-sessions";

export const { getSession, rememberSession } = delegateSessionStore("codex_delegate_sessions");
