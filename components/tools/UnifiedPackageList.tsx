"use client";

import { useEffect, useMemo, useState, type ReactNode } from "react";
import { CollapseChevron } from "@/components/ui/CollapseChevron";
import {
  AlertTriangle,
  Boxes,
  ChevronDown,
  ChevronRight,
  KeyRound,
  Lock,
  Package,
  Settings,
  Trash2,
} from "lucide-react";
import { api } from "@/api/client";
import { usePackages } from "@/hooks/usePackages";
import { pushErrorToast } from "@/lib/ui/error-report";
import { useAppContext } from "@/contexts/AppContext";
import { ProviderLogo } from "@/components/models/ProviderLogo";
import { groupByProvider, OTHER_PROVIDER_KEY } from "@/components/tools/provider-grouping";
import { ToolSettingInput } from "./ToolSettingInput";
import { ToolSettingsActionRow } from "./ToolSettingsActionRow";
import { ToolSettingsStatus } from "./ToolSettingsStatus";
import type {
  BuiltinToolCategoryInfo,
  DefaultLangChainPackageInfo,
  ExtensionsListResponse,
  ExternalToolInfo,
  LangChainPackageManifestRecord,
} from "@/api/types";
import { errorMessage } from "@/lib/utils/error";

import { confirmAction } from "@/lib/ui/confirm";

// Built-in categories, bundled defaults, npm manifests and drop-in `.cjs` files all become LangChain tools.
type Kind = "builtin" | "default" | "npm" | "dropin";

interface UnifiedRow {
  kind: Kind;
  id: string;
  title: string;
  description: string;
  toolNames: string[];
  toolCount: number;
  capability?: "read" | "write" | "execute";
  toolCounts?: { read: number; write: number; execute: number };
  enabled?: boolean;
  installed?: boolean;
  npmPackage?: string;
  packageImport?: string;
  category?: string;
  integrationId?: string;
  file?: string;
  external?: ExternalToolInfo;
  hasSecretIssues?: boolean;
  hasConfigIssues?: boolean;
}

const SOURCE_LABELS: Record<Kind, string> = {
  builtin: "Built-in",
  default: "Default",
  npm: "npm",
  dropin: "Drop-in",
};

const SOURCE_BADGE_CLASS: Record<Kind, string> = {
  builtin:
    "bg-sky-50 dark:bg-sky-950/40 text-sky-800 dark:text-sky-300 border-sky-200 dark:border-sky-900",
  default:
    "bg-violet-50 dark:bg-violet-950/40 text-violet-800 dark:text-violet-300 border-violet-200 dark:border-violet-900",
  npm:
    "bg-emerald-50 dark:bg-emerald-950/40 text-emerald-800 dark:text-emerald-300 border-emerald-200 dark:border-emerald-900",
  dropin:
    "bg-amber-50 dark:bg-amber-950/40 text-amber-800 dark:text-amber-300 border-amber-200 dark:border-amber-900",
};

const NEUTRAL_BADGE_CLASS = "bg-surface-3 text-fg-subtle border-border";

const CATEGORY_BLURB: Record<string, string> = {
  Memory: "Long-term recall: remember/recall facts across sessions.",
  Documents: "Semantic search over folders you indexed (RAG).",
  Files: "Read / write / list files in the workspace.",
  Shell: "Execute shell commands locally.",
  Web: "Fetch URLs and run web searches.",
  Images: "Generate images via configured providers.",
  Voice: "Synthesize speech via TTS.",
  Schedule: "Create one-off and recurring scheduled tasks.",
  Atlassian: "Jira and Confluence read/write.",
  JiraAlign: "Jira Align portfolio-level read/write.",
  GitHub: "Issues, pull requests, code search via the GitHub API.",
  Mail: "Read, manage, and send mail via Gmail / Outlook / iCloud.",
  Calendar: "Read and write calendar events on Google / Outlook / iCloud.",
  Tasks: "Manage tasks and reminders on Microsoft To Do / iCloud Reminders.",
  Microsoft: "Microsoft Graph escape hatch + unified search + People resolver.",
  Config: "Read/write Jarela's own settings.",
  Skills: "Read/write markdown playbooks agents load on demand.",
};

// Every agent can always use skills (lib/agents/run-thread.ts#SELF_CONFIG_TOOLS), so this category can't be turned off.
const ALWAYS_ON_BUILTIN_CATEGORY = "Skills";

const SECRET_MASK = "********";

const GROUP_PREVIEW = 8;
const KIND_ORDER: Kind[] = ["builtin", "default", "npm", "dropin"];
const KIND_LABEL: Record<Kind, string> = {
  builtin: "Built-in",
  default: "Default packages",
  npm: "npm packages",
  dropin: "Drop-in tools",
};

const TOGGLE_ERROR: Record<Kind, { title: string; field: string }> = {
  builtin: { title: "Couldn't toggle category", field: "category" },
  default: { title: "Couldn't toggle package", field: "id" },
  npm: { title: "Couldn't toggle package", field: "name" },
  dropin: { title: "Couldn't toggle tool", field: "name" },
};

const FIELD_CLASS =
  "rounded-md border border-border bg-surface-2 px-3 py-2 text-sm text-fg outline-none focus:border-fg-faint";

function isAlwaysOn(row: UnifiedRow) {
  return row.kind === "builtin" && row.category === ALWAYS_ON_BUILTIN_CATEGORY;
}

function buildRows(
  builtins: BuiltinToolCategoryInfo[],
  defaults: DefaultLangChainPackageInfo[],
  manifests: LangChainPackageManifestRecord[],
  ext: ExtensionsListResponse | null,
): UnifiedRow[] {
  return [
    ...builtins.map((r): UnifiedRow => ({
      kind: "builtin",
      id: `builtin:${r.category}`,
      title: r.category,
      description: CATEGORY_BLURB[r.category] ?? "",
      toolNames: r.toolNames,
      toolCount: r.toolCount,
      enabled: r.enabled,
      category: r.category,
    })),
    ...defaults.map((p): UnifiedRow => ({
      kind: "default",
      id: `default:${p.id}`,
      title: p.label,
      // Uninstalled bundles stay listed so the toggle can install them on enable (ADR-0121).
      description: p.installed ? p.description : `${p.description} — not installed (${p.npmPackage})`,
      toolNames: [],
      toolCount: p.toolCounts.read + p.toolCounts.write + p.toolCounts.execute,
      toolCounts: p.toolCounts,
      enabled: p.enabled,
      installed: p.installed,
      npmPackage: p.npmPackage,
      category: p.category,
      integrationId: p.integrationId,
    })),
    ...manifests.map((m): UnifiedRow => ({
      kind: "npm",
      id: `npm:${m.name}`,
      title: m.name,
      description: `${m.manifest.package}#${m.manifest.export}`,
      toolNames: [],
      toolCount: 1,
      capability: m.manifest.capability,
      packageImport: `${m.manifest.package}#${m.manifest.export}`,
      category: m.manifest.category,
      enabled: m.enabled,
    })),
    ...(ext?.tools ?? []).map((t): UnifiedRow => ({
      kind: "dropin",
      id: `dropin:${t.name}`,
      title: t.name,
      description: t.description,
      toolNames: [t.name],
      toolCount: 1,
      category: t.category ?? undefined,
      file: t.file ?? undefined,
      enabled: t.enabled,
      external: t,
      hasSecretIssues: t.secrets.some((s) => s.required && !s.is_set),
      hasConfigIssues: t.config.some((s) => s.required && s.value === null && !s.default),
    })),
  ];
}

function usePackageSources() {
  const packages = usePackages();
  const { loadResult, manifests } = packages;
  const [builtins, setBuiltins] = useState<BuiltinToolCategoryInfo[]>([]);
  const [ext, setExt] = useState<ExtensionsListResponse | null>(null);
  const [loadingExtras, setLoadingExtras] = useState(true);

  async function loadExtras() {
    setLoadingExtras(true);
    try {
      const [cats, exts] = await Promise.all([api.builtinTools.list(), api.extensions.list()]);
      setBuiltins(cats);
      setExt(exts);
    } catch (e) {
      pushErrorToast({
        title: "Couldn't load packages",
        error: e,
        context: { panel: "packages", action: "list" },
      });
    } finally {
      setLoadingExtras(false);
    }
  }

  useEffect(() => {
    void loadExtras();
  }, []);

  const rows = useMemo(
    () => buildRows(builtins, loadResult?.defaults ?? [], manifests, ext),
    [builtins, loadResult, manifests, ext],
  );

  return { packages, setBuiltins, ext, setExt, loadingExtras, loadExtras, rows };
}

function usePackageFilters(rows: UnifiedRow[]) {
  const [query, setQuery] = useState("");
  const [kindFilter, setKindFilter] = useState<"all" | Kind>("all");
  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return rows.filter((r) => {
      if (kindFilter !== "all" && r.kind !== kindFilter) return false;
      if (!q) return true;
      const hay = `${r.title} ${r.description} ${r.category ?? ""} ${r.npmPackage ?? ""} ${r.packageImport ?? ""}`.toLowerCase();
      return hay.includes(q);
    });
  }, [rows, query, kindFilter]);

  // Searching or filtering shows every match; otherwise sources are collapsible previews.
  const searching = query.trim() !== "" || kindFilter !== "all";
  const groups = useMemo(
    () => KIND_ORDER
      .map((kind) => ({ kind, rows: filtered.filter((r) => r.kind === kind) }))
      .filter((g) => g.rows.length > 0),
    [filtered],
  );
  const counts = Object.fromEntries(
    KIND_ORDER.map((kind) => [kind, rows.filter((r) => r.kind === kind).length]),
  ) as Record<Kind, number>;
  return { query, setQuery, kindFilter, setKindFilter, filtered, searching, groups, counts };
}

function usePackageRowActions(sources: ReturnType<typeof usePackageSources>) {
  const { dispatch } = useAppContext();
  const { setBuiltins, setExt, packages: { setDefaultEnabled, setManifestEnabled, deleteManifest } } = sources;
  const [busy, setBusy] = useState<Record<string, boolean>>({});
  async function mutate(
    row: UnifiedRow,
    title: string,
    context: Record<string, unknown>,
    operation: () => Promise<void>,
  ) {
    setBusy((b) => ({ ...b, [row.id]: true }));
    try {
      await operation();
    } catch (e) {
      pushErrorToast({ title, error: e, context: { panel: "packages", ...context } });
    } finally {
      setBusy((b) => ({ ...b, [row.id]: false }));
    }
  }

  function toggle(row: UnifiedRow) {
    const key = row.id.slice(row.kind.length + 1);
    const next = !row.enabled;
    const operations: Record<Kind, () => Promise<void>> = {
      builtin: async () => {
        await api.builtinTools.setEnabled(key, next);
        setBuiltins((prev) => prev.map((r) => (r.category === key ? { ...r, enabled: next } : r)));
      },
      default: () => setDefaultEnabled(key, next),
      npm: () => setManifestEnabled(key, next),
      dropin: async () => {
        await api.extensions.setDropinEnabled(key, next);
        setExt((prev) => prev && {
          ...prev,
          tools: prev.tools.map((t) => (t.name === key ? { ...t, enabled: next } : t)),
        });
      },
    };
    const { title, field } = TOGGLE_ERROR[row.kind];
    return mutate(row, title, {
      action: `toggle-${row.kind}`, [field]: key, target_enabled: next,
    }, operations[row.kind]);
  }

  async function removeManifest(row: UnifiedRow) {
    const name = row.id.slice("npm:".length);
    if (typeof window !== "undefined") {
      if (!(await confirmAction({ message: `Delete manifest "${name}"?`, destructive: true }))) return;
    }
    await mutate(row, "Couldn't delete manifest", {
      action: "delete-manifest", name,
    }, () => deleteManifest(name));
  }

  function openCredentials(integrationId: string) {
    dispatch({ type: "SET_TAB", tab: "settings" });
    dispatch({ type: "SET_SELECTION", tab: "settings", itemId: "credentials" });
    if (typeof window !== "undefined") {
      const url = new URL(window.location.href);
      url.searchParams.set("tab", "settings");
      url.searchParams.set("item", "credentials");
      url.searchParams.set("scrollTo", integrationId);
      window.history.replaceState({}, "", url.toString());
    }
  }

  return { busy, toggle, removeManifest, openCredentials };
}

export function UnifiedPackageList() {
  const sources = usePackageSources();
  const { packages: { loadResult, refresh }, ext, loadingExtras, loadExtras, rows } = sources;
  const actions = usePackageRowActions(sources);
  const { query, setQuery, kindFilter, setKindFilter, filtered, searching, groups, counts } = usePackageFilters(rows);
  const dropInDir = ext?.directories.tools;
  const manifestErrors = loadResult?.errors ?? [];
  const extErrors = ext?.errors.filter((e) => e.kind === "tool") ?? [];
  const view = {
    expanded: useState<Record<string, boolean>>({}),
    openGroups: useState<GroupFlags>({}),
    showAll: useState<GroupFlags>({}),
  };

  return (
    <section className="space-y-3">
      <header className="space-y-1">
        <div className="flex items-center gap-2">
          <Boxes size={14} className="text-fg-subtle" />
          <h3 className="text-sm font-semibold text-fg">Installed packages</h3>
        </div>
        <p className="text-xs text-fg-faint">
          Every LangChain-style tool surface in one place: built-in categories,
          bundled defaults, npm-installed packages, and drop-in <code className="font-mono text-[11px]">.cjs</code>{" "}
          files{dropInDir ? <> from <span className="font-mono break-all">{dropInDir}</span></> : null}.
        </p>
      </header>

      <div className="grid gap-2 md:grid-cols-[minmax(0,1fr)_180px]">
        <input
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder="Filter by name, package, or category"
          className={FIELD_CLASS}
        />
        <select
          value={kindFilter}
          onChange={(e) => setKindFilter(e.target.value as typeof kindFilter)}
          className={FIELD_CLASS}
          aria-label="Source filter"
        >
          <option value="all">All sources ({rows.length})</option>
          {KIND_ORDER.map((kind) => (
            <option key={kind} value={kind}>{SOURCE_LABELS[kind]} ({counts[kind]})</option>
          ))}
        </select>
      </div>

      {loadingExtras && rows.length === 0 ? (
        <p className="text-fg-faint text-sm py-3 text-center">Loading…</p>
      ) : filtered.length === 0 ? (
        <p className="rounded-lg border border-border bg-surface-2 px-3 py-4 text-sm text-fg-faint text-center">
          No packages match the current filters.
        </p>
      ) : (
        <PackageGroups groups={groups} searching={searching} view={view} actions={actions} loadExtras={loadExtras} />
      )}

      {(manifestErrors.length > 0 || extErrors.length > 0) && (
        <div className="rounded-lg border border-amber-500/40 bg-amber-500/10 px-3 py-2.5 space-y-1">
          <div className="flex items-center gap-2 text-xs font-semibold text-amber-800 dark:text-amber-300">
            <AlertTriangle size={13} /> Load errors
          </div>
          <ul className="space-y-1 text-xs text-fg-muted">
            {[
              ...manifestErrors.map((e) => ({ key: `m-${e.manifest}`, source: e.manifest, error: e.error })),
              ...extErrors.map((e, i) => ({ key: `x-${e.file}-${i}`, source: e.file, error: e.error })),
            ].map((e) => (
              <li key={e.key} className="break-words">
                <span className="font-mono break-all">{e.source}</span>: {e.error}
              </li>
            ))}
          </ul>
          <button
            type="button"
            onClick={() => {
              void refresh();
              void loadExtras();
            }}
            className="text-[11px] text-accent hover:text-accent-hover"
          >
            Re-scan
          </button>
        </div>
      )}
    </section>
  );
}

type GroupFlags = Partial<Record<Kind, boolean>>;

type StatePair<T> = [T, React.Dispatch<React.SetStateAction<T>>];

function PackageGroups({ groups, searching, view, actions, loadExtras }: {
  groups: Array<{ kind: Kind; rows: UnifiedRow[] }>;
  searching: boolean;
  view: { expanded: StatePair<Record<string, boolean>>; openGroups: StatePair<GroupFlags>; showAll: StatePair<GroupFlags> };
  actions: ReturnType<typeof usePackageRowActions>;
  loadExtras: () => Promise<void>;
}) {
  const { busy, toggle, removeManifest, openCredentials } = actions;
  const { expanded: [expanded, setExpanded], openGroups: [openGroups, setOpenGroups], showAll: [showAll, setShowAll] } = view;
  return (
    <div className="space-y-3">
      {groups.map((g) => {
        const isOpen = searching || (openGroups[g.kind] ?? g.kind !== "builtin");
        const limit = searching || showAll[g.kind] ? g.rows.length : GROUP_PREVIEW;
        return (
          <div key={g.kind}>
            <button
              type="button"
              aria-expanded={isOpen}
              disabled={searching}
              onClick={() => setOpenGroups((m) => ({ ...m, [g.kind]: !isOpen }))}
              className="control-tap touch-manipulation flex w-full items-center gap-1.5 text-left text-[11px] font-medium uppercase tracking-wide text-fg-faint hover:text-fg-muted"
            >
              <CollapseChevron open={isOpen} />
              {KIND_LABEL[g.kind]}
              <span className="normal-case tracking-normal">({g.rows.length})</span>
            </button>
            {isOpen && (
              <ul className="mt-1 space-y-2">
                {g.rows.slice(0, limit).map((row) => (
                  <PackageListRow
                    key={row.id}
                    row={row}
                    busy={Boolean(busy[row.id])}
                    expanded={Boolean(expanded[row.id])}
                    onToggleExpand={() => setExpanded((m) => ({ ...m, [row.id]: !m[row.id] }))}
                    onToggleEnabled={isAlwaysOn(row) ? undefined : () => toggle(row)}
                    onRemove={row.kind === "npm" ? () => removeManifest(row) : undefined}
                    onConfigureCredentials={
                      row.kind === "default" && row.integrationId
                        ? () => openCredentials(row.integrationId!)
                        : undefined
                    }
                    onSecretsSaved={loadExtras}
                  />
                ))}
              </ul>
            )}
            {isOpen && g.rows.length > limit && (
              <button
                type="button"
                onClick={() => setShowAll((m) => ({ ...m, [g.kind]: true }))}
                className="control-tap touch-manipulation mt-1 text-[11px] text-accent hover:text-accent-hover"
              >
                Show all {g.rows.length}
              </button>
            )}
          </div>
        );
      })}
    </div>
  );
}

function Tag({ className, children }: { className: string; children: ReactNode }) {
  return (
    <span className={`text-[10px] uppercase tracking-wide px-1.5 py-0.5 rounded border ${className}`}>
      {children}
    </span>
  );
}

interface PackageListRowProps {
  row: UnifiedRow;
  busy: boolean;
  expanded: boolean;
  onToggleExpand: () => void;
  onToggleEnabled?: () => void | Promise<void>;
  onRemove?: () => void | Promise<void>;
  onConfigureCredentials?: () => void;
  onSecretsSaved: () => void | Promise<void>;
}

function PackageListRow({
  row,
  busy,
  expanded,
  onToggleExpand,
  onToggleEnabled,
  onRemove,
  onConfigureCredentials,
  onSecretsSaved,
}: PackageListRowProps) {
  const canExpand =
    row.toolNames.length > 0 || row.kind === "dropin" || Boolean(row.packageImport);

  return (
    <li className="rounded-lg border border-border bg-surface-2 px-3 py-2.5">
      <div className="flex items-start gap-3">
        <button
          type="button"
          onClick={onToggleExpand}
          disabled={!canExpand}
          className="shrink-0 mt-0.5 text-fg-faint hover:text-fg disabled:opacity-30 disabled:cursor-default"
          aria-label={expanded ? "Collapse" : "Expand"}
        >
          {!canExpand ? <Package size={14} /> : expanded ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
        </button>
        <div className="flex-1 min-w-0">
          <div className="flex items-center gap-2 flex-wrap">
            <span className="text-sm font-semibold text-fg break-words">{row.title}</span>
            <Tag className={SOURCE_BADGE_CLASS[row.kind]}>{SOURCE_LABELS[row.kind]}</Tag>
            {row.capability && <Tag className={NEUTRAL_BADGE_CLASS}>{row.capability}</Tag>}
            {row.category && row.kind !== "builtin" && (
              <Tag className={NEUTRAL_BADGE_CLASS}>{row.category}</Tag>
            )}
            <span className="text-[11px] text-fg-faint">
              {row.toolCount} tool{row.toolCount === 1 ? "" : "s"}
            </span>
            {row.toolCounts && (
              <span className="text-[11px] text-fg-faint">
                ({row.toolCounts.read} r · {row.toolCounts.write} w · {row.toolCounts.execute} x)
              </span>
            )}
            {row.hasSecretIssues && <Tag className={SOURCE_BADGE_CLASS.dropin}>missing secrets</Tag>}
            {row.hasConfigIssues && <Tag className={SOURCE_BADGE_CLASS.dropin}>missing config</Tag>}
          </div>
          {row.description && (
            <p className="text-xs text-fg-muted mt-0.5 break-words">{row.description}</p>
          )}
          <div className="flex items-center gap-2 mt-1.5 flex-wrap min-w-0">
            {[row.npmPackage, row.file].filter(Boolean).map((text) => (
              <code key={text} className="text-[10px] text-fg-faint font-mono break-all">{text}</code>
            ))}
            {onConfigureCredentials && (
              <button
                type="button"
                onClick={onConfigureCredentials}
                className="text-[11px] text-accent hover:text-accent-hover underline-offset-2 hover:underline"
              >
                Configure credentials
              </button>
            )}
          </div>
        </div>
        <div className="flex items-center gap-2 shrink-0 pt-0.5">
          {onToggleEnabled ? (
            <label className="text-[11px] text-fg-faint flex items-center gap-1 select-none">
              <input
                type="checkbox"
                checked={Boolean(row.enabled)}
                disabled={busy}
                onChange={() => void onToggleEnabled()}
              />
              enabled
            </label>
          ) : isAlwaysOn(row) ? (
            <span
              className="text-[11px] text-fg-faint flex items-center gap-1"
              title="Every agent can always list/read/write skills — this category can't be turned off"
            >
              <Lock size={11} /> always on
            </span>
          ) : null}
          {onRemove && (
            <button
              type="button"
              onClick={() => void onRemove()}
              disabled={busy}
              className="rounded-md border border-border px-2 py-1.5 text-xs text-fg-muted hover:text-fg hover:bg-surface-3 disabled:opacity-50"
              aria-label="Delete manifest"
            >
              <Trash2 className="w-3.5 h-3.5" />
            </button>
          )}
        </div>
      </div>

      {expanded && row.toolNames.length > 0 && <ExpandedToolList toolNames={row.toolNames} />}
      {expanded && row.kind === "npm" && row.packageImport && (
        <div className="mt-2 ml-6 text-[11px] text-fg-faint font-mono break-all">
          {row.packageImport}
        </div>
      )}
      {expanded && row.kind === "dropin" && row.external && (
        <DropInSecretsEditor tool={row.external} onSaved={onSecretsSaved} />
      )}
    </li>
  );
}

// Tool names grouped by third-party provider so multi-vendor categories (e.g. Mail) break out per brand.
function ExpandedToolList({ toolNames }: { toolNames: string[] }) {
  const groups = groupByProvider(toolNames, (n) => n);
  return (
    <div className="mt-2 ml-6 space-y-1.5">
      {groups.map((g) => (
        <div key={g.provider} className="rounded-md border border-border/60 bg-surface-3/40 p-1.5">
          <div className="flex items-center gap-1.5 mb-1 text-[10px] uppercase tracking-wide text-fg-subtle">
            {g.provider !== OTHER_PROVIDER_KEY && <ProviderLogo name={g.provider} size={11} />}
            <span className="font-medium">{g.label}</span>
            <span className="text-fg-faint normal-case tracking-normal">({g.items.length})</span>
          </div>
          <ul className="flex flex-wrap gap-1">
            {g.items.map((n) => (
              <li
                key={n}
                title={n}
                className="font-mono text-[10px] px-1.5 py-0.5 rounded bg-surface-2 text-fg-muted"
              >
                {g.provider !== OTHER_PROVIDER_KEY && n.startsWith(g.provider + "_")
                  ? n.slice(g.provider.length + 1)
                  : n}
              </li>
            ))}
          </ul>
        </div>
      ))}
    </div>
  );
}

type SecretField = ExternalToolInfo["secrets"][number];
type ConfigField = ExternalToolInfo["config"][number];
type Values = Record<string, string>;

const secretInitial = (s: SecretField) => (s.is_set ? SECRET_MASK : "");
const configInitial = (s: ConfigField) => s.value ?? s.default ?? "";

function useFieldForm<F extends { key: string }>(toolName: string, fields: F[], initial: (field: F) => string) {
  const toValues = () => Object.fromEntries(fields.map((f) => [f.key, initial(f)]));
  const [values, setValues] = useState<Values>(toValues);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [status, setStatus] = useState<string | null>(null);

  useEffect(() => {
    setValues(Object.fromEntries(fields.map((f) => [f.key, initial(f)])));
  }, [toolName, fields, initial]);

  async function save(persist: (values: Values) => Promise<void>, success: string) {
    setSaving(true);
    setError(null);
    setStatus(null);
    try {
      await persist(values);
      setStatus(success);
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setSaving(false);
    }
  }

  const setValue = (key: string, value: string) => setValues((v) => ({ ...v, [key]: value }));
  return { values, setValue, saving, error, status, save };
}

function FieldBlock({ icon, title, form, onSave, saveLabel, hint, children }: {
  icon: ReactNode;
  title: string;
  form: { saving: boolean; error: string | null; status: string | null };
  onSave: () => void;
  saveLabel: string;
  hint: string;
  children: ReactNode;
}) {
  return (
    <div className="space-y-2">
      <div className="flex items-center gap-1 text-[11px] text-fg-faint">
        {icon} {title}
      </div>
      {children}
      <ToolSettingsStatus status={form.status} error={form.error} />
      <ToolSettingsActionRow
        onSave={onSave}
        saving={form.saving}
        saveLabel={saveLabel}
        savingLabel="Saving..."
        hint={hint}
      />
    </div>
  );
}

function DropInSecretsEditor({ tool, onSaved }: { tool: ExternalToolInfo; onSaved: () => void | Promise<void> }) {
  const secrets = useFieldForm(tool.name, tool.secrets, secretInitial);
  const config = useFieldForm(tool.name, tool.config, configInitial);
  if (tool.secrets.length === 0 && tool.config.length === 0) {
    return (
      <p className="mt-2 ml-6 text-[11px] text-fg-faint">
        This drop-in tool declares no credentials or configuration.
      </p>
    );
  }

  const saveSecrets = () => secrets.save(async (values) => {
    const payload = Object.fromEntries(tool.secrets
      .map((s) => [s.key, values[s.key]] as const)
      .filter(([, v]) => v !== undefined && v !== SECRET_MASK));
    await api.extensions.saveToolSecrets(tool.name, payload);
    await onSaved();
  }, "Credentials saved.");

  const saveConfig = () => config.save(async (values) => {
    const payload = Object.fromEntries(tool.config
      .map((s) => [s.key, values[s.key]] as const)
      .filter(([, v]) => v !== undefined));
    await api.extensions.saveToolConfig(tool.name, payload);
    await onSaved();
  }, "Configuration saved.");

  return (
    <div className="mt-2 ml-6 border-l border-border/60 pl-3 space-y-4">
      {tool.secrets.length > 0 && (
        <FieldBlock
          icon={<KeyRound size={11} />}
          title="Credentials"
          form={secrets}
          onSave={() => { void saveSecrets(); }}
          saveLabel="Save credentials"
          hint="Leave a field empty to clear it. Stored encrypted at rest."
        >
          {tool.secrets.map((s) => (
            <label key={s.key} className="block">
              <span className="text-xs text-fg-subtle">
                {s.label ?? s.key}
                {s.required && <span className="text-rose-600 dark:text-rose-400 ml-0.5">*</span>}
              </span>
              {s.description && (
                <span className="block text-[11px] text-fg-faint">{s.description}</span>
              )}
              <input
                type="password"
                autoComplete="off"
                value={secrets.values[s.key] ?? ""}
                onChange={(e) => secrets.setValue(s.key, e.target.value)}
                onFocus={(e) => {
                  if (e.currentTarget.value === SECRET_MASK) e.currentTarget.select();
                }}
                placeholder={s.is_set ? "" : "not configured"}
                className="mt-0.5 w-full px-2 py-1 text-sm bg-surface border border-border rounded font-mono"
              />
            </label>
          ))}
        </FieldBlock>
      )}

      {tool.config.length > 0 && (
        <FieldBlock
          icon={<Settings size={11} />}
          title="Configuration"
          form={config}
          onSave={() => { void saveConfig(); }}
          saveLabel="Save configuration"
          hint="Leave a field empty to reset to default."
        >
          {tool.config.map((s) => (
            <ToolSettingInput
              key={s.key}
              label={s.label ?? s.key}
              hint={s.description}
              required={s.required}
              type={s.type}
              value={config.values[s.key] ?? ""}
              onChange={(v) => config.setValue(s.key, v)}
              placeholder={s.default ?? "not configured"}
            />
          ))}
        </FieldBlock>
      )}
    </div>
  );
}
