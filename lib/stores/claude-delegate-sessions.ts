import { delegateSessionStore } from "./delegate-sessions";

export const { getSession, rememberSession } = delegateSessionStore("claude_delegate_sessions");
