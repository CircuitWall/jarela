import { TextInput, TextArea } from "@/components/ui/TextField";
import { getKnownModelLimits } from "@/lib/providers/known-context-windows";
import type { ModelEditorForm } from "./useModelEditorForm";

/** Catalog value from the last pick, else the curated table; only a hint, since empty means "automatic". */
function suggestedLimit(picked: string | null, known: number | null | undefined): number | null {
  const fromCatalog = Number(picked);
  if (picked && Number.isFinite(fromCatalog) && fromCatalog > 0) return fromCatalog;
  return known && known > 0 ? known : null;
}

function LimitHint({ suggested, current, unit }: { suggested: number | null; current: string; unit: string }) {
  if (suggested === null) return null;
  const value = Number(current);
  const explicit = current.trim() !== "" && Number.isFinite(value);
  return (
    <span className="text-[10px] text-fg-faint mt-0.5 block">
      {explicit && value < suggested
        ? `The model supports ${suggested.toLocaleString()} ${unit}; this lower cap is used as set.`
        : `Model limit: ${suggested.toLocaleString()} ${unit}. Leave empty to use it.`}
    </span>
  );
}

export function TemperatureMaxTokensRow({ form }: { form: ModelEditorForm }) {
  return (
    <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
      <label className="block">
        <span className="text-xs text-fg-subtle mb-1 block">Temperature</span>
        <TextInput
          type="number" min="0" max="2" step="0.1"
          value={form.temperature}
          onChange={(e) => form.setTemperature(e.target.value)}
          placeholder="0.7"
        />
      </label>
      <MaxTokensField form={form} />
    </div>
  );
}

function LimitField({ label, value, onChange, auto, known, unit, min }: {
  label: string;
  value: string;
  onChange: (value: string) => void;
  auto: string | null;
  known: number | null | undefined;
  unit: string;
  min?: string;
}) {
  const suggested = suggestedLimit(auto, known);
  return (
    <label className="block">
      <span className="text-xs text-fg-subtle mb-1 block">{label}</span>
      <TextInput
        type="number" min={min}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        placeholder={suggested ? `Automatic (${suggested})` : "Automatic"}
      />
      <LimitHint suggested={suggested} current={value} unit={unit} />
    </label>
  );
}

function MaxTokensField({ form }: { form: ModelEditorForm }) {
  return (
    <LimitField
      label="Max tokens"
      value={form.maxTokens}
      onChange={form.setMaxTokens}
      auto={form.autoMaxTokens}
      known={getKnownModelLimits(form.provider, form.modelId)?.max_output_tokens}
      unit="output tokens"
    />
  );
}

export function ContextWindowField({ form }: { form: ModelEditorForm }) {
  return (
    <LimitField
      label="Context window tokens"
      min="1"
      value={form.contextWindowTokens}
      onChange={form.setContextWindowTokens}
      auto={form.autoContextWindowTokens}
      known={getKnownModelLimits(form.provider, form.modelId)?.context_length}
      unit="context tokens"
    />
  );
}

/** Per-model tool bounds: free-form params that only narrow the globals; blank inherits. */
export function ToolLimitsFields({ form }: { form: ModelEditorForm }) {
  const fields = [
    {
      label: "Max tools per turn", min: "1", value: form.maxTools, onChange: form.setMaxTools, placeholder: "Global limit",
      hint: "Blank inherits JARELA_PROVIDER_TOOL_LIMIT. The provider hard cap (128 on OpenAI-compatible APIs) still applies.",
    },
    {
      label: "Tool bind budget", min: "0", value: form.toolBindBudget, onChange: form.setToolBindBudget, placeholder: "Global budget",
      hint: "Blank inherits JARELA_TOOL_BIND_BUDGET. 0 binds every pinned tool.",
    },
  ];
  return (
    <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
      {fields.map((f) => (
        <label key={f.label} className="block">
          <span className="text-xs text-fg-subtle mb-1 block">{f.label}</span>
          <TextInput type="number" min={f.min} step="1" value={f.value} onChange={(e) => f.onChange(e.target.value)} placeholder={f.placeholder} />
          <span className="text-[10px] text-fg-faint mt-0.5 block">{f.hint}</span>
        </label>
      ))}
    </div>
  );
}

export function HostedWebSearchField({ form }: { form: ModelEditorForm }) {
  if (form.provider !== "openai") return null;
  return (
    <label className="flex items-start gap-2 cursor-pointer">
      <input
        type="checkbox"
        className="mt-0.5 rounded border-border"
        checked={form.openaiWebSearch}
        onChange={(e) => form.setOpenaiWebSearch(e.target.checked)}
      />
      <span className="min-w-0">
        <span className="text-xs text-fg-subtle block">Provider-hosted web search</span>
        <span className="text-[10px] text-fg-faint block">
          Sends search through OpenAI for models that advertise it. The provider bills search
          separately; Jarela&apos;s per-turn estimate excludes it. Applies to agent turns only.
        </span>
      </span>
    </label>
  );
}

export function ExtraHeadersField({ form }: { form: ModelEditorForm }) {
  return (
    <label className="block">
      <span className="text-xs text-fg-subtle mb-1 block">Extra headers (JSON, optional)</span>
      <TextArea
        className="font-mono h-20 resize-none"
        value={form.extraHeaders}
        onChange={(e) => form.setExtraHeaders(e.target.value)}
        placeholder='{"X-Custom": "value"}'
      />
    </label>
  );
}
