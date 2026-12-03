import { delegateSessionStore } from "./delegate-sessions";

export const { getSession, rememberSession } = delegateSessionStore("codex_delegate_sessions");
