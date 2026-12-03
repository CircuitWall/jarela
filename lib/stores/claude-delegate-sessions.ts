// Per-project Claude Code session id for `claude_delegate` (ADR-0071).
//
// A follow-up `claude_delegate` call against the same project_key resumes
// the same `claude` CLI session (`--resume <session_id>`) instead of
// starting fresh, so the sub-agent accumulates context for that project
// across many separate delegate calls. Replaces the prior external tool's
// hand-rolled JSON sessions file — this repo keeps all persistent state
// in SQLite (`getDb()`).

import { delegateSessionStore } from "./delegate-sessions";

export const { getSession, rememberSession } = delegateSessionStore("claude_delegate_sessions");
