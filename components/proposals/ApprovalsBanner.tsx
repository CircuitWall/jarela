"use client";
import { Check, ChevronDown, ChevronUp, ShieldAlert, X } from "lucide-react";
import { useMemo, useState, useEffect, useRef, useId } from "react";
import { api } from "@/api/client";
import type { IntegrationDefinition, PendingAction } from "@/api/types";
import { pushToast } from "@/lib/ui/toasts";
import { errorMessage } from "@/lib/utils/error";
import { choiceProposalSchema } from "@/lib/proposals/choice";
import type { ChoiceResponse } from "./ChoiceFields";
import { ChoiceRequestCard } from "./ChoiceRequestCard";
import { ArtifactPreview } from "./ArtifactPreview";
import { SkillExecutionPreview } from "./SkillExecutionPreview";
import { AuthoringOperationPreview } from "./AuthoringOperationPreview";

const PAYLOAD_PREVIEW_CHARS = 6_000;
const PAYLOAD_EXPANDED_PREVIEW_CHARS = 20_000;
const PAYLOAD_PREVIEW_MAX_DEPTH = 8;
const PAYLOAD_PREVIEW_MAX_ENTRIES = 120;
const PAYLOAD_PREVIEW_STRING_CHARS = 1_000;

export function formatPayloadPreview(
  payload: unknown,
  opts: {
    maxChars?: number;
    maxDepth?: number;
    maxEntries?: number;
    maxStringChars?: number;
  } = {},
): { text: string; truncated: boolean } {
  const maxChars = opts.maxChars ?? PAYLOAD_PREVIEW_CHARS;
  const maxDepth = opts.maxDepth ?? PAYLOAD_PREVIEW_MAX_DEPTH;
  const maxEntries = opts.maxEntries ?? PAYLOAD_PREVIEW_MAX_ENTRIES;
  const maxStringChars = opts.maxStringChars ?? PAYLOAD_PREVIEW_STRING_CHARS;
  const seen = new WeakSet<object>();
  let out = "";
  let truncated = false;

  const append = (s: string) => {
    if (out.length >= maxChars) {
      truncated = true;
      return false;
    }
    const room = maxChars - out.length;
    if (s.length > room) {
      out += s.slice(0, room);
      truncated = true;
      return false;
    }
    out += s;
    return true;
  };

  const writeIndent = (level: number) => append("  ".repeat(level));
  const writeString = (value: string) => {
    if (value.length > maxStringChars) {
      truncated = true;
      return append(JSON.stringify(`${value.slice(0, maxStringChars)}… (${value.length - maxStringChars} more chars)`));
    }
    return append(JSON.stringify(value));
  };

  // Array items carry a null key; an overflow marker is appended as a final item.
  const writeItems = (open: string, close: string, items: Array<[string | null, unknown]>, depth: number): boolean => {
    if (!append(open)) return false;
    for (let i = 0; i < items.length; i++) {
      const [key, val] = items[i];
      if (!append(i === 0 ? "\n" : ",\n") || !writeIndent(depth + 1)) return false;
      if (key !== null && (!writeString(key) || !append(": "))) return false;
      if (!writeValue(val, depth + 1)) return false;
    }
    if (items.length > 0 && (!append("\n") || !writeIndent(depth))) return false;
    return append(close);
  };

  const writeValue = (value: unknown, depth: number): boolean => {
    if (value === null || typeof value === "number" || typeof value === "boolean") {
      return append(JSON.stringify(value));
    }
    if (typeof value === "string") return writeString(value);
    if (typeof value === "undefined") return append(JSON.stringify("[undefined]"));
    if (typeof value === "function" || typeof value === "symbol") return writeString(`[${typeof value}]`);
    if (typeof value !== "object") return writeString(String(value));
    if (seen.has(value)) {
      truncated = true;
      return writeString("[Circular]");
    }
    if (depth >= maxDepth) {
      truncated = true;
      return writeString("[Max depth reached]");
    }

    seen.add(value);
    if (Array.isArray(value)) {
      const count = Math.min(value.length, maxEntries);
      const items = Array.from({ length: count }, (_, i): [string | null, unknown] => [null, value[i]]);
      if (value.length > count) {
        truncated = true;
        items.push([null, `… ${value.length - count} more items`]);
      }
      return writeItems("[", "]", items, depth);
    }

    const entries = Object.entries(value as Record<string, unknown>);
    const items: Array<[string | null, unknown]> = entries.slice(0, maxEntries);
    if (entries.length > items.length) {
      truncated = true;
      items.push(["…", `${entries.length - items.length} more keys`]);
    }
    return writeItems("{", "}", items, depth);
  };

  writeValue(payload, 0);
  if (truncated && out.length < maxChars) out += "\n… preview truncated";
  else if (truncated) out = `${out}\n… preview truncated`;
  return { text: out, truncated };
}

function settingsLink(tab: string, item: string | undefined, hrefLabel: string, title: string) {
  return { href: `?tab=${tab}${item === undefined ? "" : `&item=${encodeURIComponent(item)}`}`, hrefLabel, title };
}

// Deep-link target for the success toast; null for kinds without a settings target.
function approvalToastTarget(action: PendingAction): { href: string; hrefLabel: string; title: string } | null {
  const p = action.payload as Record<string, unknown>;
  const str = (k: string) => (typeof p[k] === "string" ? (p[k] as string) : undefined);
  const linkIf = (item: string | undefined, tab: string, hrefLabel: string, title: string) =>
    item ? settingsLink(tab, item, hrefLabel, title) : null;
  switch (action.kind) {
    case "enable_integration": {
      const id = str("id");
      return linkIf(id, "credentials", "Open in Credentials →", `${id} enabled`);
    }
    case "start_oauth": {
      const id = str("integration_id");
      return linkIf(id, "credentials", "Open in Credentials →", `${id} authorized`);
    }
    case "set_provider_key": {
      const name = str("name") ?? str("provider");
      return linkIf(name, "models", "Open in Models →", `${name} key saved`);
    }
    case "install_mcp":
    case "toggle_mcp":
      return linkIf(str("name") ?? str("registry_id"), "mcp", "Open in MCP →", `MCP server ${action.kind === "install_mcp" ? "installed" : "updated"}`);
    case "update_agent":
    case "update_agent_tools":
      return linkIf(str("agent_id"), "agents", "Open agent →", "Agent updated");
    case "enable_tool_category":
    case "enable_dropin_tool":
      return linkIf(str("category") ?? str("name"), "tools", "Open Tools →", "Tool permission enabled");
    // Browser access grants live in the allowed-sites list, which is also where they are revoked.
    case "allow_site": {
      const host = str("hostname");
      return host ? { href: "?tab=credentials&item=network", hrefLabel: "Manage in Allowed sites →", title: `Agent may act on ${host}` } : null;
    }
    case "upsert_harness": {
      // Prefer the apply result id (creates assign a fresh custom:<uuid>); fall back to the payload id.
      const result = (action.result ?? null) as Record<string, unknown> | null;
      const resultId = result && typeof result["id"] === "string" ? (result["id"] as string) : undefined;
      const id = resultId ?? str("id");
      return id ? settingsLink("harness", id, "Open in Harness →", "Harness saved") : settingsLink("harness", undefined, "Open Harness →", "Harness saved");
    }
    case "write_skill":
      return settingsLink("skills", undefined, "Open Skills →", "Skill saved");
    case "update_scheduled_task_prompt":
    case "update_watcher_prompt":
      return settingsLink("tasks", undefined, "Open Tasks →", "Prompt updated");
    default:
      return null;
  }
}

// Integrations with a dedicated typed OAuth start endpoint. Add an entry here
// (and an `api.integrations.<id>OauthStart`) when a new OAuth integration ships.
const OAUTH_STARTERS: Record<string, (creds: Record<string, never>) => Promise<{ authorize_url: string }>> = {
  gmail: (creds) => api.integrations.gmailOauthStart(creds),
  outlook: (creds) => api.integrations.outlookOauthStart(creds),
  atlassian: (creds) => api.integrations.atlassianOauthStart(creds),
};

function pushApprovalToast(action: PendingAction) {
  const t = approvalToastTarget(action);
  if (!t) return;
  pushToast({
    kind: "success",
    source: "system",
    sourceLabel: "Setup",
    title: t.title,
    body: action.reason ?? "Change applied.",
    agent_id: action.agent_id ?? null,
    thread_id: null,
    href: t.href,
    hrefLabel: t.hrefLabel,
    ttl: 8000,
  });
}

// Banner above the input bar listing queued proposals; polled every 4s and on visibility change.
// ADR-0010 kinds collect secrets the agent never sees in a modal; values ride in `extras`.

type SecretFormState = {
  action: PendingAction;
  fields: Array<{ key: string; label: string; secret: boolean; required: boolean; placeholder?: string }>;
  values: Record<string, string>;
  submitting: boolean;
  error: string | null;
};

interface ApprovalsBannerProps {
  agentId: string | null;
  onChange?: () => void;
  onResolved?: (action: PendingAction) => Promise<void>;
}

function useApprovalQueue({ agentId, onChange, onResolved }: ApprovalsBannerProps, responses: Record<string, ChoiceResponse>) {
  const [pending, setPending] = useState<PendingAction[]>([]);
  const [busyIds, setBusyIds] = useState<Set<string>>(new Set());
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [outcomes, setOutcomes] = useState<Record<string, PendingAction>>({});
  const settledIds = useRef(new Set<string>());
  const currentAgent = useRef(agentId);
  currentAgent.current = agentId;

  async function refresh() {
    try {
      const all = await api.pending.list("pending");
      if (currentAgent.current !== agentId) return;
      const filtered = all.filter((action) => !settledIds.current.has(action.id)
        && (!agentId || action.agent_id === agentId));
      setPending(filtered);
    } catch (e) { console.error(e); }
  }

  useEffect(() => {
    void refresh();
    const id = setInterval(refresh, 4000);
    const onVisible = () => { if (!document.hidden) void refresh(); };
    document.addEventListener("visibilitychange", onVisible);
    return () => { clearInterval(id); document.removeEventListener("visibilitychange", onVisible); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [agentId]);

  function setError(id: string, message: string) {
    setErrors((previous) => ({ ...previous, [id]: message }));
  }

  function markBusy(id: string, busy: boolean) {
    setBusyIds((p) => {
      const n = new Set(p);
      if (busy) n.add(id); else n.delete(id);
      return n;
    });
  }

  async function continueConversation(action: PendingAction) {
    if (!onResolved) return;
    markBusy(action.id, true);
    try {
      await onResolved(action);
      setError(action.id, "");
    } catch (error) {
      setError(action.id, `Outcome saved, but chat could not continue: ${errorMessage(error)}`);
    } finally { markBusy(action.id, false); }
  }

  async function recordOutcome(action: PendingAction) {
    settledIds.current.add(action.id);
    setOutcomes((previous) => ({ ...previous, [action.id]: action }));
    setPending((previous) => previous.filter((item) => item.id !== action.id));
    if (action.status === "failed") {
      setError(action.id, typeof action.result === "string" ? action.result : "Proposal failed to apply; check its status.");
    } else {
      await continueConversation(action);
    }
    onChange?.();
  }

  // Approve flow for kinds whose payload contains no secrets and no follow-up.
  async function plainApprove(action: PendingAction) {
    markBusy(action.id, true);
    try {
      const result = await api.pending.approve(action.id, action.kind === "ask_choice"
        ? { ...responses[action.id] }
        : undefined);
      if (result.status === "approved") pushApprovalToast(result);
      await recordOutcome(result);
    } catch (e) {
      setError(action.id, errorMessage(e));
    }
    finally { markBusy(action.id, false); }
  }

  async function deny(action: PendingAction) {
    markBusy(action.id, true);
    try {
      const result = await api.pending.deny(action.id);
      await recordOutcome(result);
    } catch (error) {
      setError(action.id, errorMessage(error));
    }
    finally { markBusy(action.id, false); }
  }

  return { pending, busyIds, errors, setError, outcomes, setOutcomes, markBusy, continueConversation, recordOutcome, plainApprove, deny };
}

function useApprovalSecrets(queue: ReturnType<typeof useApprovalQueue>) {
  const { markBusy, recordOutcome, deny, plainApprove, setError } = queue;
  const [secretForm, setSecretForm] = useState<SecretFormState | null>(null);
  // Dispatch on integration_id via OAUTH_STARTERS (typed client, not kickoff_path); unknown ids surface an error.
  async function approveStartOauth(action: PendingAction) {
    const integrationId = (action.payload as { integration_id?: string }).integration_id;
    markBusy(action.id, true);
    try {
      const result = await api.pending.approve(action.id);
      if (result.status !== "approved") {
        await recordOutcome(result);
        return;
      }
      const start = integrationId && Object.hasOwn(OAUTH_STARTERS, integrationId)
        ? OAUTH_STARTERS[integrationId]
        : undefined;
      if (!start) {
        throw new Error(`No OAuth start flow for "${integrationId ?? "unknown"}"`);
      }
      const resp = await start({});
      if (resp.authorize_url) window.open(resp.authorize_url, "_blank", "noopener,noreferrer");
      pushApprovalToast(result);
      await recordOutcome(result);
    } catch (error) {
      setError(action.id, errorMessage(error));
    }
    finally { markBusy(action.id, false); }
  }

  function openForm(action: PendingAction, fields: SecretFormState["fields"]) {
    setSecretForm({ action, fields, values: {}, submitting: false, error: null });
  }

  // Provider/model metadata rides in the payload; the form only collects the key and optional base URL.
  function openProviderKeyModal(action: PendingAction) {
    openForm(action, [
      { key: "api_key", label: "API key", secret: true, required: true, placeholder: "sk-…" },
      { key: "base_url", label: "Base URL (optional)", secret: false, required: false, placeholder: "https://…" },
    ]);
  }

  // Fields come from the advertised credentials schema, fetched on open.
  async function openIntegrationModal(action: PendingAction) {
    const integrationId = (action.payload as { id?: string }).id;
    if (!integrationId) return;
    markBusy(action.id, true);
    try {
      const list = await api.integrations.list();
      const def = list.definitions.find((d: IntegrationDefinition) => d.name === integrationId);
      if (!def) {
        await deny(action);
        return;
      }
      openForm(action, def.fields.map(({ key, label, secret, required, placeholder }) => ({ key, label, secret, required, placeholder })));
    } catch (e) { console.error(e); }
    finally { markBusy(action.id, false); }
  }

  async function submitSecretForm() {
    if (!secretForm) return;
    const missing = secretForm.fields
      .filter((f) => f.required && !secretForm.values[f.key]?.trim())
      .map((f) => f.label);
    if (missing.length > 0) {
      setSecretForm({ ...secretForm, error: `Required: ${missing.join(", ")}` });
      return;
    }
    setSecretForm({ ...secretForm, submitting: true, error: null });
    try {
      const extras: Record<string, string> = {};
      for (const [k, v] of Object.entries(secretForm.values)) {
        if (typeof v === "string" && v.trim()) extras[k] = v.trim();
      }
      const result = await api.pending.approve(secretForm.action.id, extras);
      if (result.status === "approved") pushApprovalToast(result);
      setSecretForm(null);
      await recordOutcome(result);
    } catch (e) {
      setSecretForm({ ...secretForm, submitting: false, error: errorMessage(e) });
    }
  }

  function approve(action: PendingAction) {
    switch (action.kind) {
      case "set_provider_key":   return openProviderKeyModal(action);
      case "enable_integration": return openIntegrationModal(action);
      case "start_oauth":        return approveStartOauth(action);
      default:                   return plainApprove(action);
    }
  }

  return { secretForm, setSecretForm, submitSecretForm, approve };
}

export function ApprovalsBanner(props: ApprovalsBannerProps) {
  const { agentId, onResolved } = props;
  const requestsId = useId();
  const [open, setOpen] = useState(false);
  const [responses, setResponses] = useState<Record<string, ChoiceResponse>>({});
  const [reviewedExecutions, setReviewedExecutions] = useState<Record<string, boolean>>({});
  const queue = useApprovalQueue(props, responses);
  const { pending, busyIds, errors, outcomes, setOutcomes, continueConversation, deny } = queue;
  const { secretForm, setSecretForm, submitSecretForm, approve } = useApprovalSecrets(queue);
  const visiblePending = pending.filter((action) => !outcomes[action.id]
    && (!agentId || action.agent_id === agentId));
  const visibleOutcomes = Object.values(outcomes).filter((action) => !agentId || action.agent_id === agentId);
  if (visiblePending.length === 0 && visibleOutcomes.length === 0 && !secretForm) return null;

  return (
    <>
      {visibleOutcomes.map((action) => (
        <div key={action.id} className="mx-4 mb-2 rounded-lg border border-border bg-surface-2 p-3 text-xs text-fg">
          <p role="status">{outcomeLabel(action)}</p>
          {errors[action.id] && <p role="alert" className="my-1 text-red-500">{errors[action.id]}</p>}
          {errors[action.id] && action.status !== "failed" && onResolved && (
            <button disabled={busyIds.has(action.id)} onClick={() => void continueConversation(action)} className="mr-3 underline">
              Retry chat continuation
            </button>
          )}
          <button onClick={() => setOutcomes((previous) => {
            const next = { ...previous };
            delete next[action.id];
            return next;
          })} className="underline">Dismiss result</button>
        </div>
      ))}
      {visiblePending.length > 0 && (
        <div className="mx-4 mb-2 rounded-lg border border-amber-700/60 bg-amber-950/30 overflow-hidden">
          <button
            onClick={() => setOpen((v) => !v)}
            aria-expanded={open}
            aria-controls={requestsId}
            className="w-full flex items-center gap-2 px-3 py-2 text-xs text-amber-800 dark:text-amber-200 hover:bg-amber-900/20 transition-colors"
          >
            <ShieldAlert size={13} className="text-amber-700 dark:text-amber-400 shrink-0" />
            <span className="font-medium">
              {visiblePending.some((action) => action.kind === "ask_choice")
                ? `${visiblePending.length} ${visiblePending.length === 1 ? "request" : "requests"} awaiting your response`
                : `${visiblePending.length} ${visiblePending.length === 1 ? "change" : "changes"} awaiting your approval`}
            </span>
            <span className="ml-auto opacity-70">{open ? <ChevronUp size={13} /> : <ChevronDown size={13} />}</span>
          </button>

          {open && (
            <div id={requestsId} className="max-h-[50dvh] overflow-y-auto border-t border-amber-700/40 divide-y divide-amber-700/30">
              {visiblePending.map((a) => {
                const busy = busyIds.has(a.id);
                const choice = a.kind === "ask_choice" ? choiceProposalSchema.safeParse(a.payload) : null;
                const response = responses[a.id] ?? { selected_values: [] };
                const validResponse = a.kind === "execute_skill" || a.kind === "execute_workflow" || a.kind === "authoring_operation"
                  ? reviewedExecutions[a.id] === true
                  : a.kind !== "ask_choice";
                return (
                  <div key={a.id} className="px-3 py-2.5 text-xs">
                    <div className="flex items-center gap-2 mb-1">
                      <span className="font-mono uppercase tracking-wide text-[10px] text-amber-700 dark:text-amber-400/80">{a.kind}</span>
                      {a.reason && <span className="text-fg">{a.reason}</span>}
                    </div>
                    {choice?.success ? (
                      <ChoiceRequestCard
                        proposal={choice.data}
                        response={response}
                        onChange={(value) => setResponses((previous) => ({ ...previous, [a.id]: value }))}
                        busy={busy}
                        error={errors[a.id]}
                        onSubmit={() => approve(a)}
                        onDismiss={() => deny(a)}
                      />
                    ) : (
                      <>
                        <ProposalPreview
                          action={a}
                          onReviewed={(value) => setReviewedExecutions((previous) => ({ ...previous, [a.id]: value }))}
                        />
                        {choice && !choice.success && <p role="alert">Invalid choice proposal. Dismiss it and request a new question.</p>}
                        {errors[a.id] && <p role="alert" className="text-red-500">{errors[a.id]}</p>}
                        <div className="flex gap-1.5 justify-end">
                          <button
                            onClick={() => deny(a)}
                            disabled={busy}
                            className="inline-flex items-center gap-1 px-2 py-1 text-[11px] rounded border border-border text-fg-subtle hover:text-fg hover:border-fg-faint disabled:opacity-50"
                          >
                            <X size={11} /> {a.kind === "ask_choice" ? "Dismiss" : "Deny"}
                          </button>
                          <button
                            onClick={() => approve(a)}
                            disabled={busy || !validResponse}
                            className="inline-flex items-center gap-1 px-2 py-1 text-[11px] rounded bg-emerald-700 hover:bg-emerald-600 text-white disabled:opacity-50"
                          >
                            <Check size={11} /> {busy ? "Submitting…" : a.kind === "ask_choice" ? "Submit response" : "Approve"}
                          </button>
                        </div>
                      </>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}

      {secretForm && (
        <SecretFormModal
          state={secretForm}
          onChangeValue={(key, val) =>
            setSecretForm({ ...secretForm, values: { ...secretForm.values, [key]: val } })
          }
          onCancel={() => setSecretForm(null)}
          onSubmit={() => void submitSecretForm()}
        />
      )}
    </>
  );
}

function outcomeLabel(action: PendingAction) {
  if (action.kind === "ask_choice") {
    return action.status === "approved" ? "Response recorded" : action.status === "failed" ? "Response failed" : "Question dismissed";
  }
  return action.status === "approved" ? "Change applied" : action.status === "denied" ? "Change denied" : "Change failed";
}

function ProposalPreview({ action: a, onReviewed }: { action: PendingAction; onReviewed: (value: boolean) => void }) {
  const p = a.payload;
  if (a.kind === "authoring_operation" && typeof p.operation_id === "string"
    && (p.operation_type === "extension" || p.operation_type === "contribution")) {
    return <AuthoringOperationPreview id={p.operation_id} type={p.operation_type} onReviewed={onReviewed} />;
  }
  if (a.kind === "execute_workflow" && typeof p.authorization_id === "string") {
    return <SkillExecutionPreview requestId={p.authorization_id} workflow onReviewed={onReviewed} />;
  }
  if (a.kind === "execute_skill" && typeof p.request_id === "string") {
    return <SkillExecutionPreview requestId={p.request_id} onReviewed={onReviewed} />;
  }
  if (a.kind === "write_skill" || a.kind === "update_scheduled_task_prompt" || a.kind === "update_watcher_prompt") {
    return <ArtifactPreview payload={p} />;
  }
  return <PayloadPreview payload={p} />;
}

function SecretFormModal({ state, onChangeValue, onCancel, onSubmit }: {
  state: SecretFormState;
  onChangeValue: (key: string, val: string) => void;
  onCancel: () => void;
  onSubmit: () => void;
}) {
  const kind = state.action.kind;
  const title = kind === "set_provider_key" ? "Provide API key" : kind === "enable_integration" ? "Enable integration" : "Provide credentials";
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 px-4">
      <div className="w-full max-w-md rounded-xl border border-border bg-surface-2 shadow-xl">
        <div className="px-4 py-3 border-b border-border">
          <h2 className="text-sm font-semibold">{title}</h2>
          {state.action.reason && (
            <p className="text-xs text-fg-subtle mt-1">{state.action.reason}</p>
          )}
        </div>
        <div className="p-4 space-y-3">
          <PayloadPreview payload={state.action.payload} subtle />
          {state.fields.map((f) => (
            <div key={f.key} className="space-y-1">
              <label htmlFor={`sec-${f.key}`} className="text-xs font-medium text-fg-subtle">
                {f.label}{f.required ? " *" : ""}
              </label>
              <input
                id={`sec-${f.key}`}
                type={f.secret ? "password" : "text"}
                value={state.values[f.key] ?? ""}
                onChange={(e) => onChangeValue(f.key, e.target.value)}
                placeholder={f.placeholder}
                autoComplete="off"
                spellCheck={false}
                className="w-full px-3 py-2 rounded border border-border bg-surface text-fg placeholder:text-fg-faint focus:border-emerald-500 focus:outline-none text-sm font-mono"
              />
            </div>
          ))}
          {state.error && (
            <div className="rounded p-2 text-xs border border-rose-700/50 bg-rose-950/30 text-rose-300">
              {state.error}
            </div>
          )}
          <p className="text-[11px] text-fg-faint">
            Sent only to your local Jarela database (encrypted at rest). The agent never sees these values.
          </p>
        </div>
        <div className="px-4 py-3 border-t border-border flex justify-end gap-2">
          <button
            type="button"
            onClick={onCancel}
            disabled={state.submitting}
            className="px-3 py-1.5 text-xs rounded border border-border text-fg-subtle hover:text-fg hover:border-fg-faint disabled:opacity-50"
          >
            Cancel
          </button>
          <button
            type="button"
            onClick={onSubmit}
            disabled={state.submitting}
            className="px-3 py-1.5 text-xs rounded bg-emerald-700 hover:bg-emerald-600 text-white disabled:opacity-50"
          >
            {state.submitting ? "Saving…" : "Approve and save"}
          </button>
        </div>
      </div>
    </div>
  );
}

function PayloadPreview({ payload, subtle = false }: { payload: unknown; subtle?: boolean }) {
  const [expanded, setExpanded] = useState(false);
  const [copied, setCopied] = useState(false);
  const preview = useMemo(
    () => formatPayloadPreview(payload, {
      maxChars: expanded ? PAYLOAD_EXPANDED_PREVIEW_CHARS : PAYLOAD_PREVIEW_CHARS,
    }),
    [expanded, payload],
  );

  async function copyFullPayload() {
    await navigator.clipboard.writeText(JSON.stringify(payload, null, 2));
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1500);
  }

  const preClass = subtle
    ? "text-[11px] text-fg-subtle font-mono whitespace-pre-wrap break-words bg-surface rounded p-2 border border-border max-h-72 overflow-auto"
    : "text-[11px] text-amber-800 dark:text-amber-200/70 font-mono whitespace-pre-wrap break-words bg-amber-950/40 rounded p-2 mb-2 max-h-56 overflow-auto";

  return (
    <div className={subtle ? "space-y-1" : "mb-2 space-y-1"}>
      <pre className={preClass}>{preview.text}</pre>
      {preview.truncated && (
        <div className="flex flex-wrap items-center gap-2 text-[11px] text-fg-faint">
          <span>Large proposal payload truncated for chat performance.</span>
          <button type="button" onClick={() => setExpanded((v) => !v)} className="underline underline-offset-2 hover:text-fg">
            {expanded ? "Show shorter preview" : "Show larger preview"}
          </button>
          <button type="button" onClick={() => { void copyFullPayload(); }} className="underline underline-offset-2 hover:text-fg">
            {copied ? "Copied" : "Copy full JSON"}
          </button>
        </div>
      )}
    </div>
  );
}
