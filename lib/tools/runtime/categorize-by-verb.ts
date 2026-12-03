import type { Capability } from "./registry";

const READ_VERBS = new Set([
  "get", "list", "read", "search", "view", "find", "fetch", "query",
  "describe", "show", "lookup", "check", "stat", "glob", "grep", "peek",
  "inspect", "snapshot", "screenshot", "extract", "status", "ls", "cat",
  "head", "tail", "diff", "preview", "render",
]);

const WRITE_VERBS = new Set([
  "create", "add", "write", "edit", "update", "modify", "set", "put",
  "patch", "append", "prepend", "insert", "rename", "move", "copy",
  "mkdir", "touch", "draft", "comment", "annotate", "vote", "save",
  "store", "log", "upload", "attach", "link", "unlink", "tag", "untag",
  "label", "unlabel", "reindex", "index", "delete", "remove", "trash",
  "drop", "clear", "reset", "undo",
]);

const EXECUTE_VERBS = new Set([
  "exec", "execute", "run", "shell", "spawn", "invoke", "call",
  "transition", "resolve", "close", "reopen", "release", "deploy",
  "publish", "schedule", "cancel", "bulk", "propose", "approve",
  "reject", "restart", "stop", "start", "install", "uninstall",
  "configure", "manage", "init", "trigger", "send", "delegate",
  "generate", "synthesize", "transcribe", "translate",
  "navigate", "click", "fill", "scroll", "type", "press", "hover",
]);

export function categorizeByVerb(toolName: string): Capability {
  const tokens = toolName.toLowerCase().split(/[_\-]/).filter((t) => t.length > 0);
  for (const token of tokens) {
    if (READ_VERBS.has(token)) return "read";
    if (WRITE_VERBS.has(token)) return "write";
    if (EXECUTE_VERBS.has(token)) return "execute";
  }
  return "execute";
}
