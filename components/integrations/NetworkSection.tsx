"use client";
import { Button } from "@/components/ui/Button";
import { Globe, RefreshCw, ShieldCheck, Trash2 } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { api } from "@/api/client";
import type { ProxyApplyResult, ProxyConfigEnvelope, ProxyMode, ProxyScheme } from "@/api/types";
import { errorMessage } from "@/lib/utils/error";

import { confirmAction } from "@/lib/ui/confirm";
import { StickyActionBar } from "@/components/ui/StickyActionBar";
import { useDirty } from "@/hooks/useDismissGuard";

const SECRET_MASK = "********";

// Network / proxy configuration card (ADR-0009, ADR-0012), kept with the other credential-bearing config.
export function NetworkSection() {
  const p = useProxySettings();
  const { mode } = p;

  return (
    <div className="mb-3 rounded-lg border border-border bg-surface-2 overflow-hidden">
      <div className="px-3 py-2.5 border-b border-border/60 flex items-start gap-2">
        <Globe size={14} className="text-fg-subtle mt-0.5" />
        <div className="flex-1 min-w-0">
          <h3 className="text-sm font-medium text-fg">Network proxy</h3>
          <p className="text-[11px] text-fg-faint mt-0.5 leading-snug">
            HTTP proxy for outbound calls (LLM providers, MCP servers, integrations). Stored encrypted.
            Changes apply to new requests immediately; in-flight streams finish on the previous proxy.
          </p>
        </div>
      </div>

      <div className="px-3 py-3 space-y-2">
        {p.loading && <p className="text-fg-faint text-xs py-2">Loading…</p>}

        {p.envOverride && (
          <div className="px-2 py-1.5 rounded bg-amber-950/30 border border-amber-800 text-[11px] text-amber-700 dark:text-amber-300">
            <code>HTTPS_PROXY</code> is set in the process environment. The in-app config is saved but not applied
            while the env var is present.
          </div>
        )}

        {!p.loading && (
          <>
            <label className="block text-xs text-fg-subtle">
              Mode
              <select
                value={mode}
                onChange={(e) => p.setMode(e.target.value as ProxyMode)}
                className={FIELD}
              >
                <option value="off">Off — direct connection</option>
                <option value="manual">Manual — host / port below</option>
                <option value="system">System (macOS) — import from scutil --proxy</option>
              </select>
            </label>

            {mode === "manual" && (
              <ManualProxyFields p={p} />
            )}

            {mode !== "off" && (
              <ProxyTrustFields p={p} />
            )}

            {p.error && (
              <div className="px-2 py-1.5 rounded bg-rose-950/40 border border-rose-800 text-xs text-rose-700 dark:text-rose-300">
                {p.error}
              </div>
            )}

            {p.result && <ProxyApplyStatus result={p.result} />}

            <div className="flex items-center gap-2 pt-1">
              {mode === "system" && (
                <button
                  onClick={p.save}
                  disabled={p.saving}
                  className="inline-flex items-center gap-1 px-2 py-1.5 text-xs rounded border border-border text-fg-muted hover:text-fg disabled:opacity-50"
                  title="Re-extract the macOS keychain trust store"
                >
                  <RefreshCw size={11} /> Refresh trust store
                </button>
              )}
              {p.configured && (
                <Button
                  variant="dangerGhost"
                  size="sm"
                  className="ml-auto"
                  onClick={p.clear}
                  title="Clear saved proxy configuration"
                >
                  <Trash2 size={11} /> Clear
                </Button>
              )}
            </div>
            <StickyActionBar
              dirty={p.dirty}
              saving={p.saving}
              onSave={() => void p.save()}
              onDiscard={() => { if (p.env) p.seed(p.env); }}
              saveLabel="Save & apply"
            />
          </>
        )}
      </div>
    </div>
  );
}

function humanBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

function useProxySettings() {
  const [env, setEnv] = useState<ProxyConfigEnvelope | null>(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<ProxyApplyResult | null>(null);

  // Editable form state, re-seeded from the server on load and after save.
  const [mode, setMode] = useState<ProxyMode>("off");
  const [scheme, setScheme] = useState<ProxyScheme>("http");
  const [host, setHost] = useState("");
  const [port, setPort] = useState("");
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [noProxy, setNoProxy] = useState("");
  const { caBundle, caLabel, fileInputRef, onCaFile, removeCa, seedCertificate } = useProxyCertificate(setError);

  const seed = useCallback((r: ProxyConfigEnvelope) => {
    const c = r.config;
    setMode(c.mode);
    setScheme(c.scheme);
    setHost(c.host ?? "");
    setPort(c.port != null ? String(c.port) : "");
    setUsername(c.username ?? "");
    setPassword(c.password ?? "");
    setNoProxy(c.no_proxy ?? "");
    seedCertificate(c.ca_bundle ?? null);
  }, [seedCertificate]);

  const applyEnvelope = useCallback((r: ProxyConfigEnvelope) => {
    setEnv(r);
    seed(r);
  }, [seed]);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      applyEnvelope(await api.proxy.get());
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setLoading(false);
    }
  }, [applyEnvelope]);

  useEffect(() => { void load(); }, [load]);

  async function save() {
    setError(null);
    setSaving(true);
    try {
      const r = await api.proxy.save({
        mode,
        scheme,
        host: host.trim() || null,
        port: port.trim() ? Number.parseInt(port, 10) : null,
        username: username.trim() || null,
        password: password.length > 0 ? password : null,
        no_proxy: noProxy.trim() || null,
        ca_bundle: caBundle && caBundle.length > 0 ? caBundle : null,
      });
      applyEnvelope(r);
      setResult(r.applied ?? null);
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setSaving(false);
    }
  }

  async function clear() {
    if (!(await confirmAction({ message: "Clear saved proxy configuration?", destructive: true, confirmLabel: "Clear" }))) return;
    setError(null);
    try {
      const r = await api.proxy.clear();
      applyEnvelope(r);
      setResult(r.applied ?? null);
    } catch (e) {
      setError(errorMessage(e));
    }
  }

  const envOverride = env?.env_override ?? false;
  const dirty = useDirty(
    { mode, scheme, host, port, username, password, noProxy, caBundle },
    !loading && env !== null,
    env,
  );
  const configured = env?.config.mode !== "off" && env?.config.updated_at != null;

  return {
    loading, envOverride, env, seed, error, result, saving, configured, dirty, save, clear,
    mode, setMode, host, setHost, port, setPort, scheme, setScheme, username, setUsername,
    password, setPassword, noProxy, setNoProxy, fileInputRef, onCaFile, caLabel, removeCa,
  };
}

function useProxyCertificate(setError: (message: string | null) => void) {
  const [caBundle, setCaBundle] = useState<string | null>(null);
  const [caLabel, setCaLabel] = useState<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const seedCertificate = useCallback((bundle: string | null) => {
    setCaBundle(bundle);
    setCaLabel(bundle ? `Saved CA bundle (${humanBytes(bundle.length)})` : null);
  }, []);

  async function onCaFile(event: React.ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    if (!file) return;
    try {
      const text = await file.text();
      if (!text.includes("-----BEGIN CERTIFICATE-----")) {
        setError(`${file.name} does not contain a PEM certificate (no BEGIN CERTIFICATE block).`);
        return;
      }
      setCaBundle(text);
      setCaLabel(`Loaded: ${file.name}`);
      setError(null);
    } catch (error) {
      setError(errorMessage(error));
    } finally {
      // Allow selecting the same file again after removal.
      if (fileInputRef.current) fileInputRef.current.value = "";
    }
  }

  function removeCa() {
    setCaBundle(null);
    setCaLabel(null);
    if (fileInputRef.current) fileInputRef.current.value = "";
  }

  return { caBundle, caLabel, fileInputRef, onCaFile, removeCa, seedCertificate };
}

function ProxyApplyStatus({ result }: { result: ProxyApplyResult }) {
  return (
    <>
      <div className="px-2 py-1.5 rounded bg-surface-3 border border-border text-[11px] text-fg-muted">
        Applied: <code className="text-fg">{result.source}</code>
        {result.proxyUrl && <> → <code className="text-fg">{result.proxyUrl}</code></>}
        {result.note && <span className="text-fg-faint"> — {result.note}</span>}
      </div>
      {result.caBundlePath && (
        <div className="px-2 py-1.5 rounded bg-emerald-950/30 border border-emerald-800 text-[11px] text-emerald-700 dark:text-emerald-300 inline-flex items-start gap-1.5">
          <ShieldCheck size={12} className="mt-0.5 shrink-0" />
          <span>
            System trust: <strong>{result.caBundleCertCount}</strong> certs from the macOS
            keychain →{" "}
            <code className="text-emerald-700 dark:text-emerald-200">{result.caBundlePath}</code>
          </span>
        </div>
      )}
    </>
  );
}

const FIELD = "mt-1 w-full px-2 py-1.5 text-sm rounded border border-border bg-surface-3 text-fg";

type ProxySettings = ReturnType<typeof useProxySettings>;

function ProxyInput({ label, className = "block text-xs text-fg-subtle", ...input }: {
  label: string;
  className?: string;
} & React.InputHTMLAttributes<HTMLInputElement>) {
  return (
    <label className={className}>
      {label}
      <input {...input} className={`${FIELD} font-mono`} />
    </label>
  );
}

function ManualProxyFields({ p }: { p: ProxySettings }) {
  return (
    <>
      <div className="grid grid-cols-4 gap-2">
        <ProxyInput
          label="Host"
          className="col-span-2 block text-xs text-fg-subtle"
          type="text"
          value={p.host}
          onChange={(e) => p.setHost(e.target.value)}
          placeholder="proxy.corp.example"
        />
        <ProxyInput label="Port" type="number" value={p.port} onChange={(e) => p.setPort(e.target.value)} placeholder="8080" />
        <label className="block text-xs text-fg-subtle">
          Scheme
          <select value={p.scheme} onChange={(e) => p.setScheme(e.target.value as ProxyScheme)} className={FIELD}>
            <option value="http">http</option>
            <option value="https">https</option>
          </select>
        </label>
      </div>

      <div className="grid grid-cols-2 gap-2">
        <ProxyInput
          label="Username (optional)"
          type="text"
          value={p.username}
          onChange={(e) => p.setUsername(e.target.value)}
          placeholder=""
        />
        <ProxyInput
          label="Password (optional)"
          type="password"
          value={p.password}
          onChange={(e) => p.setPassword(e.target.value)}
          // Focusing the masked sentinel clears it so a new password can be typed.
          onFocus={(e) => { if (e.target.value === SECRET_MASK) p.setPassword(""); }}
          placeholder=""
        />
      </div>
    </>
  );
}

function ProxyTrustFields({ p }: { p: ProxySettings }) {
  return (
    <>
      <ProxyInput
        label="No proxy (comma-separated, optional; localhost is always direct)"
        type="text"
        value={p.noProxy}
        onChange={(e) => p.setNoProxy(e.target.value)}
        placeholder=".internal,corp.example"
      />

      {/* System mode trusts the keychain extraction; a pasted bundle would conflict (ADR-0020). */}
      {p.mode !== "system" && (
        <div className="block text-xs text-fg-subtle">
          CA bundle (optional — for proxies that intercept TLS with an internal CA)
          <div className="mt-1 flex items-center gap-2 flex-wrap">
            <input
              ref={p.fileInputRef}
              type="file"
              accept=".pem,.crt,.cer,.cert,application/x-x509-ca-cert,application/x-pem-file"
              onChange={p.onCaFile}
              className="text-[11px] text-fg-faint file:mr-2 file:px-2 file:py-1 file:rounded file:border-0 file:bg-surface-3 file:text-fg file:text-[11px] file:cursor-pointer"
            />
            {p.caLabel && (
              <span className="inline-flex items-center gap-2 text-[11px] text-fg-muted">
                <code className="text-fg">{p.caLabel}</code>
                <button onClick={p.removeCa} className="text-rose-700 dark:text-rose-400 hover:underline">
                  remove
                </button>
              </span>
            )}
          </div>
        </div>
      )}

      {p.mode === "system" && (
        <p className="text-[11px] text-fg-faint leading-snug">
          Trust store comes from the macOS keychain (System + login). MDM-pushed
          corporate roots are picked up automatically. Use “Refresh trust store”
          after a cert rotation.
        </p>
      )}
    </>
  );
}
