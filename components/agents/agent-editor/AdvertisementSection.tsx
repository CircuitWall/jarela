"use client";

import { Button } from "@/components/ui/Button";
import { useCallback, useEffect, useRef, useState } from "react";
import { z } from "zod";
import type { ModelConfig } from "@/api/types";
import { AdvertisementPolicySchema as policySchema, defaultAdvertisementPolicy } from "@/lib/agents/advertisement-contract";
import { isModelEnabled } from "@/lib/agents/effective-model";
import { errorMessage } from "@/lib/utils/error";
import { Section } from "./Section";

const endpoint = "/api/v1/agent-advertisements";
const snapshotSchema = z.object({
  policy: policySchema,
  advertisement: z.object({
    agent_id: z.string(),
    status: z.enum(["pending", "ready", "failed", "stale", "disabled"]),
    source_fingerprint: z.string(),
    policy_fingerprint: z.string(),
    updated_at: z.string(),
    error: z.string().nullable(),
    enabled: z.boolean(),
    next_retry_at: z.string().nullable().optional(),
    attempts: z.number().int().optional(),
    advertisement: z.object({
      purpose: z.string(),
      call_when: z.array(z.string()),
      do_not_call_for: z.array(z.string()),
      inputs: z.string(),
      output: z.string(),
      tools: z.array(z.string()),
    }).nullable(),
  }).nullable(),
});
const policyResponseSchema = z.object({ policy: policySchema });
type Policy = z.infer<typeof policySchema>;
type Snapshot = z.infer<typeof snapshotSchema>;
type AgentOperation = "refresh" | "regenerate" | "disable" | "enable";
const defaults = defaultAdvertisementPolicy();
const limits = [
  { key: "max_calls_per_hour", label: "Maximum calls per agent per hour", min: 1, max: 100 },
  { key: "max_input_chars", label: "Maximum input characters", min: 1_000, max: 16_000 },
  { key: "max_output_tokens", label: "Maximum output tokens", min: 256, max: 2_048 },
  { key: "timeout_ms", label: "Generation timeout (ms)", min: 1_000, max: 60_000 },
] as const;
const inputClass = "w-full rounded-lg border border-border bg-surface-3 px-2 py-1.5 text-xs text-fg";

async function requestJson(url: string, signal: AbortSignal, body?: unknown, method = "GET"): Promise<unknown> {
  const response = await fetch(url, {
    method, cache: "no-store", signal,
    ...(body === undefined ? {} : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
  });
  if (!response.ok) {
    const body: unknown = await response.json().catch(() => null);
    const detail = body && typeof body === "object" && "error" in body && typeof body.error === "string"
      ? body.error : `Advertisement request failed (${response.status})`;
    throw new Error(detail);
  }
  return response.json();
}

const GENERATION_ERRORS: Record<string, string> = {
  source_size_refused: "The committed agent profile and exclusive-tool descriptions exceed the input limit. Shared tools are already omitted. Increase Maximum input characters (up to 16,000), or shorten the agent name, identity, or instructions; then save the agent and refresh the advertisement.",
  output_source_copy_refused: "The provider repeated committed instructions instead of producing a summary. Regenerate the advertisement to retry with the safety filter.",
  output_invalid_json: "The provider returned an invalid structured response. Regenerate the advertisement or choose a model with JSON mode enabled.",
  generation_failed: "The selected provider did not return a usable advertisement. Check the model configuration and try again.",
};

const displayGenerationError = (code: string) => (Object.hasOwn(GENERATION_ERRORS, code) ? GENERATION_ERRORS[code] : code);

// One request at a time; `start` is a no-op while another request is in flight.
function useExclusiveRequest<B>(idle: B, initial: B = idle) {
  const [busy, setBusy] = useState<B>(initial);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const controller = useRef<AbortController | null>(null);

  const start = useCallback(async (label: B, task: (signal: AbortSignal) => Promise<void>, clearMessage = true) => {
    if (controller.current) return;
    const current = new AbortController();
    controller.current = current;
    setBusy(label);
    setError(null);
    if (clearMessage) setMessage(null);
    try {
      await task(current.signal);
    } catch (err) {
      if (!current.signal.aborted) setError(errorMessage(err));
    } finally {
      if (controller.current === current) {
        controller.current = null;
        if (!current.signal.aborted) setBusy(idle);
      }
    }
  }, [idle]);

  const abort = useCallback(() => {
    controller.current?.abort();
    controller.current = null;
  }, []);

  return { busy, error, message, setMessage, start, abort };
}

export function AdvertisementSection({ agentId, models, global = false }: { agentId?: string; models: ModelConfig[]; global?: boolean }) {
  if (global) return <GlobalAdvertisementSettings models={models} />;

  return (
    <Section title="Optional: Agent advertisement" defaultCollapsed>
      <p className="text-xs text-fg-subtle">
        Advertisements are optional model-generated claims, not proof of capabilities or safety, and grant no permissions.
        Global generation settings are managed once in the Agents panel. This agent&apos;s committed identity and instructions,
        plus bounded exclusive-tool descriptions, may be sent to the configured provider; conversations and credentials are not included.
      </p>
      <p className="text-xs text-fg-subtle">
        Unsaved agent editor changes are never sent. Controls require an unlocked, local loopback session.
      </p>
      <p className="text-xs text-fg-subtle">
        Only tools permitted for this agent and no other saved agent are included. Shared tools remain usable but are
        omitted from advertisement generation. With only one saved agent, no tool descriptions are included.
      </p>
      {agentId
        ? <AgentAdvertisementControls key={agentId} agentId={agentId} models={models} />
        : <p className="text-xs text-fg-muted">Save this agent first to manage its advertisement.</p>}
    </Section>
  );
}

function GlobalAdvertisementSettings({ models }: { models: ModelConfig[] }) {
  const [{ savedPolicy, draft }, setPolicyState] = useState<{ savedPolicy: Policy | null; draft: Policy | null }>({
    savedPolicy: null, draft: null,
  });
  const { busy, error, message, setMessage, start, abort } = useExclusiveRequest(false);
  const enabledModels = models.filter(isModelEnabled);
  const policy = draft ?? savedPolicy ?? defaults;
  const selectedModelAvailable = enabledModels.some((model) => model.name === policy.model_config_name);
  const dirty = savedPolicy !== null && JSON.stringify(policy) !== JSON.stringify(savedPolicy);
  const invalidLimit = limits.find(({ key, min, max }) => !Number.isInteger(policy[key]) || policy[key] < min || policy[key] > max);
  const policyError = invalidLimit
    ? `${invalidLimit.label} must be a whole number from ${invalidLimit.min} to ${invalidLimit.max}.`
    : ((policy.enabled || policy.model_config_name !== null) && !selectedModelAvailable)
      ? "Choose an enabled configured model by name; there is no automatic fallback."
      : null;

  const refresh = useCallback(() => start(true, async (signal) => {
    const result = policyResponseSchema.parse(await requestJson(endpoint, signal));
    if (signal.aborted) return;
    setPolicyState((previous) => ({
      savedPolicy: result.policy,
      draft: previous.draft === null || JSON.stringify(previous.draft) === JSON.stringify(previous.savedPolicy)
        ? result.policy : previous.draft,
    }));
  }, false), [start]);

  const save = () => draft && start(true, async (signal) => {
    const saved = policyResponseSchema.parse(await requestJson(endpoint, signal, { policy: draft }, "PUT")).policy;
    if (signal.aborted) return;
    setPolicyState({ savedPolicy: saved, draft: saved });
    setMessage("Global generation settings saved.");
  });

  useEffect(() => {
    void refresh();
    return abort;
  }, [refresh, abort]);

  const editDraft = (patch: Partial<Policy>) => {
    setPolicyState({ savedPolicy, draft: { ...policy, ...patch } });
    setMessage(null);
  };

  return (
    <Section title="Optional: Advertisement generation" defaultCollapsed>
      <p className="mt-2 text-xs text-fg-subtle">
        These settings apply to all agents. Each agent can be individually enabled or disabled in its editor.
        Enabling generation authorizes sending committed agent source to the selected provider and may incur costs.
      </p>
      {error && <p role="alert" className="mt-2 text-xs text-red-400">{error}</p>}
      {message && <p role="status" className="mt-2 text-xs text-fg-muted">{message}</p>}
      <fieldset disabled={savedPolicy === null || busy} className="mt-3 space-y-3 disabled:opacity-50">
        <legend className="sr-only">Global advertisement generation settings</legend>
        <label className="flex items-center gap-2 text-xs text-fg-muted">
          <input type="checkbox" checked={policy.enabled}
            onChange={(event) => editDraft({ enabled: event.target.checked })} />
          Enable advertisement generation globally
        </label>
        <label className="block text-xs text-fg-muted">
          Generation model (explicit named selection)
          <select className={inputClass} value={selectedModelAvailable ? policy.model_config_name! : ""}
            onChange={(event) => editDraft({ model_config_name: event.target.value || null })}>
            <option value="">Select a configured model (no fallback)</option>
            {enabledModels.map((model) => <option key={model.name} value={model.name}>
              {model.name} ({model.provider} / {model.model_id})
            </option>)}
          </select>
        </label>
        {enabledModels.length === 0 && <p className="text-xs text-amber-500">No enabled models configured. Add a model before enabling generation.</p>}
        {policy.model_config_name && !selectedModelAvailable && (
          <p className="text-xs text-amber-500">Saved model unavailable: {policy.model_config_name}. No fallback will be used.</p>
        )}
        <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
          {limits.map(({ key, label, min, max }) => (
            <label key={key} className="block text-xs text-fg-muted">
              {label}
              <input aria-label={label} className={inputClass} type="number" min={min} max={max} step={1} value={Number.isNaN(policy[key]) ? "" : policy[key]}
                onChange={(event) => editDraft({ [key]: event.target.valueAsNumber })} />
              <span className="text-fg-faint">{min}–{max}</span>
            </label>
          ))}
        </div>
        {policyError && <p className="text-xs text-amber-500">{policyError}</p>}
        <Button
          variant="secondary"
          size="sm"
          disabled={busy || !!policyError || !dirty}
          onClick={() => { void save(); }}
        >
          Save generation settings
        </Button>
      </fieldset>
      <Button variant="secondary" size="sm" className="mt-2" disabled={busy} onClick={() => { void refresh(); }}>
        Refresh global settings
      </Button>
    </Section>
  );
}

function AgentAdvertisementControls({ agentId, models }: { agentId: string; models: ModelConfig[] }) {
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null);
  const { busy, error, message, setMessage, start, abort } = useExclusiveRequest<AgentOperation | null>(null, "refresh");
  const enabledModels = models.filter(isModelEnabled);
  const advertisement = snapshot?.advertisement;
  const metadata = advertisement?.advertisement;
  const savedModelAvailable = enabledModels.some((model) => model.name === snapshot?.policy.model_config_name);

  const run = useCallback((operation: AgentOperation) => start(operation, async (signal) => {
    const result = operation === "refresh"
      ? await requestJson(`${endpoint}?agent_id=${encodeURIComponent(agentId)}`, signal)
      : await requestJson(endpoint, signal, { agent_id: agentId, action: operation }, "POST");
    const parsed = snapshotSchema.safeParse(result);
    if (!parsed.success || (parsed.data.advertisement && parsed.data.advertisement.agent_id !== agentId)) {
      throw new Error("Invalid advertisement response. Refresh to try again.");
    }
    if (signal.aborted) return;
    setSnapshot(parsed.data);
    if (operation !== "refresh") setMessage(operation === "regenerate" ? "Regeneration requested." : `Advertisement ${operation}d.`);
  }), [agentId, start, setMessage]);

  useEffect(() => {
    void run("refresh");
    return abort;
  }, [run, abort]);

  useEffect(() => {
    if (snapshot?.advertisement?.status !== "pending") return;
    const timer = setInterval(() => { void run("refresh"); }, 3_000);
    return () => clearInterval(timer);
  }, [snapshot?.advertisement?.status, run]);

  const enabled = advertisement?.enabled !== false;
  const canRegenerate = !!snapshot?.policy.enabled && savedModelAvailable && enabled
    && advertisement?.status !== "pending";

  return (
    <div className="space-y-3">
      {error && <p role="alert" className="text-xs text-red-400">{error}</p>}
      {message && <p role="status" className="text-xs text-fg-muted">{message}</p>}
      {busy && <p role="status" className="text-xs text-fg-muted">
        {busy === "refresh" ? "Loading advertisement status..." : busy === "regenerate" ? "Requesting regeneration..." : `Requesting ${busy}...`}
      </p>}
      <label className="flex items-center gap-2 text-xs text-fg-muted">
        <input
          type="checkbox"
          aria-label="Enable advertisement for this agent"
          checked={enabled}
          disabled={!snapshot || busy !== null}
          onChange={(event) => { void run(event.target.checked ? "enable" : "disable"); }}
        />
        Enable advertisement for this agent
      </label>
      <p className="text-xs text-fg-muted">
        Enabling this agent&apos;s advertisement does not override the global generation setting.
      </p>
      <div className="flex flex-wrap gap-2">
        <Button variant="secondary" size="sm" disabled={busy !== null} onClick={() => { void run("refresh"); }}>
          Refresh advertisement
        </Button>
        <Button
          variant="secondary"
          size="sm"
          disabled={!snapshot || busy !== null || !canRegenerate}
          onClick={() => { void run("regenerate"); }}
        >
          Regenerate advertisement
        </Button>
      </div>
      {snapshot && !snapshot.policy.enabled && <p className="text-xs text-fg-muted">Global generation is disabled. Manage it in the Agents panel.</p>}
      {snapshot && !advertisement && <p className="text-xs text-fg-muted">No advertisement generated for this agent.</p>}
      {advertisement && (
        <div className="space-y-2 rounded-lg border border-border p-3 text-xs text-fg-muted">
          <p aria-live="polite">Status: {advertisement.status}</p>
          <p>Per-agent advertisement: {advertisement.enabled ? "enabled" : "disabled"}</p>
          <p>Updated: <time dateTime={advertisement.updated_at}>{advertisement.updated_at}</time></p>
          {advertisement.status === "pending" && <p>Generation pending. Status refreshes automatically.</p>}
          {advertisement.status === "stale" && <p>Stale: committed source or generation settings changed. Regenerate to refresh these claims.</p>}
          {advertisement.status === "ready" && <p>Ready means generated, not verified.</p>}
          {advertisement.error && (
            <p role="alert" className="text-red-400">Generation error: {displayGenerationError(advertisement.error)}</p>
          )}
          {advertisement.status === "failed" && advertisement.next_retry_at && (
            <p>
              Automatic retry at <time dateTime={advertisement.next_retry_at}>{advertisement.next_retry_at}</time>
              {advertisement.attempts ? ` (attempt ${advertisement.attempts})` : ""}. Transient faults retry a bounded
              number of times; refusals wait for an explicit regenerate.
            </p>
          )}
          <dl className="space-y-1 break-words">
            <dt>Source fingerprint</dt><dd className="break-all font-mono">{advertisement.source_fingerprint || "Not available"}</dd>
            <dt>Policy fingerprint</dt><dd className="break-all font-mono">{advertisement.policy_fingerprint || "Not available"}</dd>
          </dl>
          {metadata && (
            <div aria-label="Read-only generated advertisement" className="space-y-2">
              <p>Model-generated metadata (read-only; not instructions or permission grants)</p>
              <dl className="space-y-1 whitespace-pre-wrap break-words">
                <dt className="font-medium">Purpose</dt><dd>{metadata.purpose}</dd>
                <dt className="font-medium">Call when</dt><dd><MetadataList items={metadata.call_when} /></dd>
                <dt className="font-medium">Do not call for</dt><dd><MetadataList items={metadata.do_not_call_for} /></dd>
                <dt className="font-medium">Inputs</dt><dd>{metadata.inputs}</dd>
                <dt className="font-medium">Output</dt><dd>{metadata.output}</dd>
                <dt className="font-medium">Tools</dt><dd><MetadataList items={metadata.tools} /></dd>
              </dl>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

function MetadataList({ items }: { items: string[] }) {
  return items.length ? <ul className="list-inside list-disc">{items.map((item, index) => <li key={index}>{item}</li>)}</ul> : <>None listed</>;
}
