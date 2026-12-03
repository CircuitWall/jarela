"use client";

import { useEffect, useState, type ReactNode } from "react";
import { ChevronDown, ChevronRight, Check, RefreshCw, X } from "lucide-react";
import { usePackages } from "@/hooks/usePackages";
import { pushErrorToast } from "@/lib/ui/error-report";
import { api } from "@/api/client";
import type { LangChainCatalogEntry } from "@/api/types";
import type { BuiltinCategory } from "@/lib/tools/runtime/registry";

// Local literal keeps the server-only registry out of the bundle; `satisfies` catches drift.
const CATEGORIES = [
  "Memory", "Documents", "Files", "Shell", "Web", "Images", "Voice",
  "Schedule", "Atlassian", "JiraAlign", "GitHub", "Mail", "Calendar",
  "Tasks", "Microsoft", "Config", "Agent",
] as const satisfies readonly BuiltinCategory[];

const CAPABILITIES = ["read", "write", "execute"] as const;

interface ManifestFormState {
  name: string;
  package: string;
  exportName: string;
  category: (typeof CATEGORIES)[number];
  capability: (typeof CAPABILITIES)[number];
  requiredEnv: string;
}

const EMPTY_FORM: ManifestFormState = {
  name: "",
  package: "",
  exportName: "",
  category: "Web",
  capability: "execute",
  requiredEnv: "",
};

const MANIFEST_TEXT_FIELDS: Array<{ key: "name" | "package" | "exportName" | "requiredEnv"; placeholder: string; label: string }> = [
  { key: "name", placeholder: "name (e.g. tavily)", label: "Manifest name" },
  { key: "package", placeholder: "package (e.g. @langchain/community/tools/tavily_search)", label: "Package import path" },
  { key: "exportName", placeholder: "export (blank = all tools in package)", label: "Export name" },
  { key: "requiredEnv", placeholder: "required env, comma-separated", label: "Required env vars" },
];

const FIELD_CLASS =
  "rounded-md border border-border bg-surface-2 px-3 py-2 text-sm text-fg outline-none focus:border-fg-faint";
const ROW_CLASS = "flex items-center gap-2 rounded-md border border-border bg-surface-1 px-3 py-2";
const ROW_BUTTON_CLASS =
  "rounded-md border border-border px-2 py-1 text-xs text-fg-muted hover:bg-surface-3 hover:text-fg disabled:opacity-50";
const DECISION_BUTTON_CLASS =
  "rounded-md border border-border px-2 py-1.5 text-xs text-fg-muted hover:text-fg hover:bg-surface-3 inline-flex items-center gap-1";

type PackageCommands = ReturnType<typeof usePackages>;

async function withErrorToast(title: string, context: Record<string, unknown>, run: () => Promise<unknown>) {
  try {
    await run();
  } catch (e) {
    pushErrorToast({ title, error: e, context: { panel: "packages", ...context } });
  }
}

function usePackageInstaller(install: PackageCommands["install"], setForm: (form: ManifestFormState) => void) {
  const [installSpec, setInstallSpec] = useState("");
  const [installVersion, setInstallVersion] = useState("");
  const [installing, setInstalling] = useState(false);
  const [installNotice, setInstallNotice] = useState<string | null>(null);
  const [catalog, setCatalog] = useState<LangChainCatalogEntry[]>([]);
  const [catalogSelection, setCatalogSelection] = useState<string>("");

  useEffect(() => {
    let cancelled = false;
    // Catalog is a convenience; failing to load shouldn't break the panel.
    void api.packages
      .catalog()
      .then((res) => {
        if (!cancelled) setCatalog(res.entries ?? []);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, []);

  function applyCatalogEntry(id: string) {
    setCatalogSelection(id);
    const entry = id ? catalog.find((e) => e.id === id) : undefined;
    if (!entry) return;
    setInstallSpec(entry.npmPackage);
    setInstallVersion("");
    setInstallNotice(null);
    setForm({
      name: entry.id.replace(/[^a-z0-9_-]+/g, "_"),
      package: entry.manifestPackage ?? entry.npmPackage,
      exportName: entry.exportName,
      category: (CATEGORIES as readonly string[]).includes(entry.category)
        ? (entry.category as (typeof CATEGORIES)[number])
        : "Web",
      capability: entry.capability ?? "execute",
      requiredEnv: (entry.requiredEnv ?? []).join(", "),
    });
  }

  async function runInstall(action: string, spec: string, installArgs: Parameters<PackageCommands["install"]>) {
    setInstalling(true);
    setInstallNotice(null);
    await withErrorToast("Install failed", { action, spec }, async () => {
      const res = await install(...installArgs);
      const custom = action === "install";
      if (res.status === "pending") {
        setInstallNotice(custom
          ? `Publisher "${res.publisher}" not in allowlist — pending approval below.`
          : `Publisher "${res.publisher}" requires approval below.`);
        return;
      }
      const found = res.tools.length;
      setInstallNotice(custom
        ? `Installed ${res.resolvedPackage}@${res.installedVersion ?? "?"} (${found} tool${found === 1 ? "" : "s"} found).`
        : `Installed ${res.resolvedPackage}@${res.installedVersion ?? "?"}.`);
      if (custom) {
        setInstallSpec("");
        setInstallVersion("");
      }
    });
    setInstalling(false);
  }

  function handleInstall(e: React.FormEvent) {
    e.preventDefault();
    if (!installSpec.trim()) return;
    return runInstall("install", installSpec, [installSpec.trim(), installVersion.trim() || undefined]);
  }

  const handleInstallDefault = (spec: string) => runInstall("install-default", spec, [spec]);

  return {
    installSpec, setInstallSpec, installVersion, setInstallVersion, installing, installNotice,
    setInstallNotice, catalog, catalogSelection, applyCatalogEntry, handleInstall, handleInstallDefault,
  };
}

function usePackageActions(
  { remove, approveInstall, denyInstall, reload }: Pick<PackageCommands, "remove" | "approveInstall" | "denyInstall" | "reload">,
  setInstallNotice: (notice: string) => void,
) {
  const [removing, setRemoving] = useState<string | null>(null);
  const handleApprove = (id: string) =>
    withErrorToast("Approval failed", { action: "approve", id }, () => approveInstall(id));
  const handleDeny = (id: string) =>
    withErrorToast("Deny failed", { action: "deny", id }, () => denyInstall(id));
  const handleReload = () => withErrorToast("Reload failed", { action: "reload" }, reload);

  async function handleRemove(spec: string) {
    setRemoving(spec);
    await withErrorToast("Remove failed", { action: "remove", spec }, async () => {
      await remove(spec);
      setInstallNotice(`Removed ${spec}.`);
    });
    setRemoving(null);
  }

  return { removing, handleApprove, handleDeny, handleReload, handleRemove };
}

function useManifestEditor(createManifest: PackageCommands["createManifest"]) {
  const [form, setForm] = useState<ManifestFormState>(EMPTY_FORM);
  const [savingManifest, setSavingManifest] = useState(false);

  async function handleCreateManifest(e: React.FormEvent) {
    e.preventDefault();
    if (!form.name.trim() || !form.package.trim()) return;
    setSavingManifest(true);
    await withErrorToast("Couldn't create manifest", { action: "create-manifest", name: form.name }, async () => {
      const requiredEnv = form.requiredEnv.split(",").map((s) => s.trim()).filter(Boolean);
      await createManifest({
        name: form.name.trim(),
        package: form.package.trim(),
        // Blank export = wildcard: register every StructuredTool-shaped export of the package.
        export: form.exportName.trim() || "*",
        category: form.category,
        capability: form.capability,
        requiredEnv: requiredEnv.length > 0 ? requiredEnv : undefined,
      });
      setForm(EMPTY_FORM);
    });
    setSavingManifest(false);
  }

  return { form, setForm, savingManifest, handleCreateManifest };
}

// Collapsible "Install package" section: npm install form, approvals queue, and manifest editor.
export function InstallPanel() {
  const packages = usePackages();
  const { pending, manifests, loadResult } = packages;
  const [open, setOpen] = useState(false);
  const manifestEditor = useManifestEditor(packages.createManifest);
  const installer = usePackageInstaller(packages.install, manifestEditor.setForm);
  const actions = usePackageActions(packages, installer.setInstallNotice);
  return (
    <section className="rounded-lg border border-border bg-surface-2">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        className="w-full flex items-center gap-2 px-3 py-2.5 text-left hover:bg-surface-3 rounded-lg"
        aria-expanded={open}
      >
        {open ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
        <span className="text-sm font-semibold text-fg flex-1">Install package</span>
        {pending.length > 0 && (
          <span className="text-[10px] uppercase tracking-wide px-1.5 py-0.5 rounded border bg-amber-50 dark:bg-amber-950/40 text-amber-800 dark:text-amber-300 border-amber-200 dark:border-amber-900">
            {pending.length} pending
          </span>
        )}
        <span className="text-[11px] text-fg-faint">
          {open ? "Hide" : "Install from npm or add a manifest"}
        </span>
      </button>

      {open && (
        <div className="border-t border-border px-3 py-3 space-y-5">
          <p className="text-xs text-fg-faint">
            Hot-load vanilla LangChain tool packages from npm without a rebuild.
            Trusted publishers (<code className="font-mono text-[11px]">@langchain/</code>,{" "}
            <code className="font-mono text-[11px]">@circuitwall/</code>,{" "}
            <code className="font-mono text-[11px]">langchain</code>) install
            immediately; everything else waits for approval below.
          </p>
          {loadResult?.packagesDir && (
            <p className="text-[11px] text-fg-faint font-mono">
              {loadResult.packagesDir}
            </p>
          )}

          <OptionalPackages loadResult={loadResult} installer={installer} actions={actions} />
          <PackageInstallForm installer={installer} handleReload={actions.handleReload} />
          <InstalledManifests manifests={manifests} actions={actions} />
          <PendingInstalls pending={pending} actions={actions} />
          <ManifestEditor editor={manifestEditor} />
        </div>
      )}
    </section>
  );
}

type Installer = ReturnType<typeof usePackageInstaller>;
type PackageActions = ReturnType<typeof usePackageActions>;

function SectionTitle({ children }: { children: ReactNode }) {
  return <h4 className="text-xs font-semibold text-fg-muted uppercase tracking-wide">{children}</h4>;
}

function OptionalPackages({ loadResult, installer, actions }: {
  loadResult: PackageCommands["loadResult"];
  installer: Pick<Installer, "installing" | "handleInstallDefault">;
  actions: Pick<PackageActions, "removing" | "handleRemove">;
}) {
  const { installing, handleInstallDefault } = installer;
  const { removing, handleRemove } = actions;
  if (!loadResult?.defaults || loadResult.defaults.length === 0) return null;
  return (
    <section className="space-y-2">
      <SectionTitle>Optional integrations</SectionTitle>
      <p className="text-xs text-fg-faint">
        Install only the integrations you use. They load immediately after installation and can be removed here later.
      </p>
      <ul className="space-y-1.5">
        {loadResult.defaults.map((item) => (
          <li key={item.id} className={ROW_CLASS}>
            <span className="min-w-0 flex-1 text-xs text-fg">{item.label}</span>
            <code className="hidden text-[10px] text-fg-faint md:block">{item.npmPackage}</code>
            <button
              type="button"
              onClick={() => void (item.installed
                ? handleRemove(item.npmPackage)
                : handleInstallDefault(item.npmPackage))}
              disabled={installing || removing === item.npmPackage}
              className={ROW_BUTTON_CLASS}
              aria-label={`${item.installed ? "Remove" : "Install"} ${item.label}`}
            >
              {removing === item.npmPackage ? "Removing…" : item.installed ? "Remove" : "Install"}
            </button>
          </li>
        ))}
      </ul>
    </section>
  );
}

function CatalogEntryDetails({ entry }: { entry: LangChainCatalogEntry }) {
  return (
    <p className="text-[11px] text-fg-faint">
      Export: <code className="font-mono">{entry.exportName}</code>
      {entry.requiredEnv && entry.requiredEnv.length > 0 && (
        <>
          {" "}
          · Requires:{" "}
          <code className="font-mono">{entry.requiredEnv.join(", ")}</code>
        </>
      )}
      {entry.docsUrl && (
        <>
          {" "}
          ·{" "}
          <a href={entry.docsUrl} target="_blank" rel="noreferrer" className="underline hover:text-fg">
            Docs
          </a>
        </>
      )}
    </p>
  );
}

function PackageInstallForm({ installer, handleReload }: { installer: Installer; handleReload: PackageActions["handleReload"] }) {
  const {
    catalog, catalogSelection, applyCatalogEntry, handleInstall, installSpec, setInstallSpec,
    installVersion, setInstallVersion, installing, installNotice,
  } = installer;
  const selectedEntry = catalogSelection ? catalog.find((e) => e.id === catalogSelection) : undefined;
  return (
    <section className="space-y-2">
      <div className="flex items-center gap-2">
        <h4 className="text-xs font-semibold text-fg-muted uppercase tracking-wide flex-1">
          Install from npm
        </h4>
        <button
          type="button"
          onClick={handleReload}
          className="shrink-0 rounded-md border border-border px-2.5 py-1.5 text-xs text-fg-muted hover:text-fg hover:bg-surface-3 inline-flex items-center gap-1.5"
          aria-label="Reload installed packages"
        >
          <RefreshCw className="w-3.5 h-3.5" /> Reload
        </button>
      </div>
      {catalog.length > 0 && (
        <div className="space-y-1">
          <label htmlFor="catalog-picker" className="block text-[11px] text-fg-faint">
            Pick from curated LangChain tools (auto-fills the form below):
          </label>
          <select
            id="catalog-picker"
            value={catalogSelection}
            onChange={(e) => applyCatalogEntry(e.target.value)}
            className={`w-full ${FIELD_CLASS}`}
            aria-label="Curated LangChain tool catalog"
          >
            <option value="">— Choose a tool —</option>
            {catalog.map((entry) => (
              <option key={entry.id} value={entry.id}>
                {entry.label} ({entry.npmPackage}) — {entry.description}
              </option>
            ))}
          </select>
          {selectedEntry && <CatalogEntryDetails entry={selectedEntry} />}
        </div>
      )}
      <form onSubmit={handleInstall} className="grid gap-2 md:grid-cols-[minmax(0,1fr)_140px_auto]">
        <input
          type="text"
          value={installSpec}
          onChange={(e) => setInstallSpec(e.target.value)}
          placeholder="@langchain/community"
          className={FIELD_CLASS}
          aria-label="Package spec"
        />
        <input
          type="text"
          value={installVersion}
          onChange={(e) => setInstallVersion(e.target.value)}
          placeholder="version (optional)"
          className={FIELD_CLASS}
          aria-label="Version"
        />
        <button
          type="submit"
          disabled={installing || !installSpec.trim()}
          className="rounded-md border border-border bg-surface-2 px-3 py-2 text-sm text-fg hover:bg-surface-3 disabled:opacity-50 disabled:cursor-not-allowed"
        >
          {installing ? "Installing…" : "Install"}
        </button>
      </form>
      {installNotice && <p className="text-xs text-fg-muted">{installNotice}</p>}
    </section>
  );
}

function InstalledManifests({ manifests, actions }: { manifests: PackageCommands["manifests"]; actions: PackageActions }) {
  const { removing, handleRemove } = actions;
  if (manifests.length === 0) return null;
  return (
    <section className="space-y-2">
      <SectionTitle>Installed packages</SectionTitle>
      <ul className="space-y-1.5">
        {manifests.map(({ name, manifest: { package: spec } }) => (
          <li key={name} className={ROW_CLASS}>
            <code className="min-w-0 flex-1 truncate text-xs text-fg">{spec}</code>
            <button
              type="button"
              onClick={() => void handleRemove(spec)}
              disabled={removing === spec}
              className={ROW_BUTTON_CLASS}
              aria-label={`Remove ${spec}`}
            >
              {removing === spec ? "Removing…" : "Remove"}
            </button>
          </li>
        ))}
      </ul>
    </section>
  );
}

function PendingInstalls({ pending, actions }: { pending: PackageCommands["pending"]; actions: PackageActions }) {
  const { handleApprove, handleDeny } = actions;
  if (pending.length === 0) return null;
  return (
    <section className="space-y-2">
      <SectionTitle>Pending approvals ({pending.length})</SectionTitle>
      <ul className="space-y-2">
        {pending.map((p) => (
          <li key={p.id} className="rounded-lg border border-border bg-surface-1 px-3 py-2.5">
            <div className="flex items-start gap-3">
              <div className="flex-1 min-w-0">
                <div className="text-sm font-mono text-fg">
                  {p.spec}
                  {p.version ? `@${p.version}` : ""}
                </div>
                <p className="text-xs text-fg-muted mt-0.5">
                  Publisher <span className="font-mono">{p.publisher}</span> · {p.reason}
                </p>
              </div>
              <div className="flex gap-1.5 shrink-0">
                <button
                  type="button"
                  onClick={() => handleApprove(p.id)}
                  className={DECISION_BUTTON_CLASS}
                  aria-label={`Approve ${p.spec}`}
                >
                  <Check className="w-3.5 h-3.5" /> Approve
                </button>
                <button
                  type="button"
                  onClick={() => handleDeny(p.id)}
                  className={DECISION_BUTTON_CLASS}
                  aria-label={`Deny ${p.spec}`}
                >
                  <X className="w-3.5 h-3.5" /> Deny
                </button>
              </div>
            </div>
          </li>
        ))}
      </ul>
    </section>
  );
}

function ManifestEditor({ editor }: { editor: ReturnType<typeof useManifestEditor> }) {
  const { form, setForm, handleCreateManifest, savingManifest } = editor;
  return (
    <section className="space-y-2">
      <SectionTitle>Add manifest</SectionTitle>
      <p className="text-xs text-fg-faint">
        Maps an exported class from an installed npm package to a built-in
        category. Surfaced under <code className="font-mono text-[11px]">/api/v1/tools</code>{" "}
        after a reload.
      </p>
      <form onSubmit={handleCreateManifest} className="rounded-lg border border-border bg-surface-1 p-3 space-y-2">
        <div className="grid gap-2 md:grid-cols-2">
          {MANIFEST_TEXT_FIELDS.map(({ key, placeholder, label }) => (
            <input
              key={key}
              type="text"
              value={form[key]}
              onChange={(e) => setForm({ ...form, [key]: e.target.value })}
              placeholder={placeholder}
              className={FIELD_CLASS}
              aria-label={label}
            />
          ))}
          <select
            value={form.category}
            onChange={(e) => setForm({ ...form, category: e.target.value as ManifestFormState["category"] })}
            className={FIELD_CLASS}
            aria-label="Category"
          >
            {CATEGORIES.map((c) => <option key={c} value={c}>{c}</option>)}
          </select>
          <select
            value={form.capability}
            onChange={(e) => setForm({ ...form, capability: e.target.value as ManifestFormState["capability"] })}
            className={FIELD_CLASS}
            aria-label="Capability"
          >
            {CAPABILITIES.map((c) => <option key={c} value={c}>{c}</option>)}
          </select>
        </div>
        <div className="flex justify-end">
          <button
            type="submit"
            disabled={savingManifest || !form.name.trim() || !form.package.trim()}
            className="rounded-md border border-border bg-surface-2 px-3 py-1.5 text-xs text-fg hover:bg-surface-3 disabled:opacity-50 disabled:cursor-not-allowed"
          >
            {savingManifest ? "Saving…" : "Add manifest"}
          </button>
        </div>
      </form>
    </section>
  );
}
