import { join } from "node:path";
import { getDataDir } from "@/lib/db/data-dir";
import { NodeSqliteSaver } from "./sqlite-checkpoint-saver";

// Per-thread graph state that survives restarts, in its own checkpoints.db so
// LangGraph's schema stays independent of lib/db migrations (both WAL).

const CHECKPOINT_PATH = join(getDataDir(), "checkpoints.db");

let _saver: NodeSqliteSaver | null = null;

export function getCheckpointer(): NodeSqliteSaver {
  if (!_saver) {
    _saver = NodeSqliteSaver.fromConnString(CHECKPOINT_PATH);
  }
  return _saver;
}
