import { promises as fs, type FSWatcher, watch as fsWatch } from "node:fs";
import { join } from "node:path";
import { getOrCreateGlobal } from "@/lib/utils/global-state";
import { listEnabledDocumentSources } from "@/lib/stores/document-sources";
import { ALLOWED_EXT, SKIP_DIRS, lowerExt } from "@/lib/documents/indexer";
import "@/lib/documents/reindex-local-file";
import type { ScriptFiring, TriggerFiring, TriggerHandler } from "../types";

export const FS_WATCH_KIND = "fs_watch";

const DEBOUNCE_MS = 500;

interface WatcherState {
  sourceId: string;
  rootPath: string;
  watcher: FSWatcher | null;
  debounceTimers: Map<string, NodeJS.Timeout>;
}

const state = getOrCreateGlobal("__jarela_fs_watch_state", () => ({
  watchers: new Map<string, WatcherState>(),
  pending: new Map<string, { source_id: string; abs: string }>(),
  unsupportedLogged: new Set<string>(),
}));

function scheduleDebounce(w: WatcherState, abs: string): void {
  const existing = w.debounceTimers.get(abs);
  if (existing) clearTimeout(existing);
  const t = setTimeout(() => {
    w.debounceTimers.delete(abs);
    state.pending.set(`${w.sourceId}:${abs}`, { source_id: w.sourceId, abs });
  }, DEBOUNCE_MS);
  if (typeof t.unref === "function") t.unref();
  w.debounceTimers.set(abs, t);
}

function handleEvent(w: WatcherState, filename: string | null): void {
  if (!filename) return;
  const segments = filename.split(/[\\/]+/).filter((s) => s.length > 0);
  if (segments.length === 0) return;
  if (segments.slice(0, -1).some((seg) => SKIP_DIRS.has(seg) || seg.startsWith("."))) return;
  if (!ALLOWED_EXT.has(lowerExt(segments[segments.length - 1]))) return;
  scheduleDebounce(w, join(w.rootPath, ...segments));
}

async function attachWatcher(sourceId: string, rootPath: string): Promise<void> {
  if (state.watchers.has(sourceId)) return;
  try { if (!(await fs.stat(rootPath)).isDirectory()) return; } catch { return; }

  const w: WatcherState = { sourceId, rootPath, watcher: null, debounceTimers: new Map() };
  try {
    w.watcher = fsWatch(rootPath, { recursive: true, persistent: false }, (_event, filename) => handleEvent(w, filename ? String(filename) : null));
    w.watcher.on("error", (err) => console.warn(`[triggers/fs_watch] watcher error for ${rootPath}:`, err.message));
  } catch (err) {
    const e = err as NodeJS.ErrnoException;
    if (e.code === "ERR_FEATURE_UNAVAILABLE_ON_PLATFORM") {
      if (!state.unsupportedLogged.has(sourceId)) {
        console.warn(`[triggers/fs_watch] recursive fs.watch unsupported on this platform; relying on the full sweep for source "${rootPath}"`);
        state.unsupportedLogged.add(sourceId);
      }
      return;
    }
    console.warn(`[triggers/fs_watch] failed to attach watcher to ${rootPath}:`, e.message);
    return;
  }
  state.watchers.set(sourceId, w);
}

function detachWatcher(sourceId: string): void {
  const w = state.watchers.get(sourceId);
  if (!w) return;
  for (const t of w.debounceTimers.values()) clearTimeout(t);
  w.debounceTimers.clear();
  try { w.watcher?.close(); } catch { /* noop */ }
  state.watchers.delete(sourceId);
}

async function syncWatchers(): Promise<void> {
  const sources = listEnabledDocumentSources().filter((s) => s.kind === "local_folder");
  const wantSourceIds = new Set(sources.map((s) => s.id));
  for (const sourceId of Array.from(state.watchers.keys())) {
    if (!wantSourceIds.has(sourceId)) detachWatcher(sourceId);
  }
  for (const s of sources) await attachWatcher(s.id, s.path);
}

function drainPending(): ScriptFiring[] {
  const now = Date.now();
  const firings = Array.from(state.pending.values(), ({ source_id, abs }): ScriptFiring => ({
    id: `${source_id}:${abs}:${now}`,
    kind: FS_WATCH_KIND,
    mode: "script",
    script: "documents.reindex_local_file",
    args: { source_id, abs },
  }));
  state.pending.clear();
  return firings;
}

function detachAll(): void {
  for (const sourceId of Array.from(state.watchers.keys())) detachWatcher(sourceId);
  state.pending.clear();
}

export const fsWatchHandler: TriggerHandler = {
  kind: FS_WATCH_KIND,

  start: syncWatchers,
  sync: syncWatchers,

  async stop(): Promise<void> { detachAll(); },

  getDueFirings: (_asOf: Date): TriggerFiring[] => drainPending(),

  markFired(): void {},
};

export function __resetFsWatchState(): void {
  detachAll();
  state.unsupportedLogged.clear();
}

export function __pushEventForTest(sourceId: string, rootPath: string, filename: string): void {
  let w = state.watchers.get(sourceId);
  if (!w) {
    w = { sourceId, rootPath, watcher: null, debounceTimers: new Map() };
    state.watchers.set(sourceId, w);
  }
  handleEvent(w, filename);
}
