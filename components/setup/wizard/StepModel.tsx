"use client";
import { ShieldCheck, Star, Trash2 } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import type { ModelConfig } from "@/api/types";
import { api } from "@/api/client";
import { ModelEditor } from "@/components/models/ModelEditor";
import { ProviderLogo } from "@/components/models/ProviderLogo";
import { errorMessage } from "@/lib/utils/error";
import { StepShell } from "./StepShell";
import { AddAnotherButton, CreateFirstButton, RowIconButton, StepTips } from "./StepParts";

import { confirmAction } from "@/lib/ui/confirm";

interface StepModelProps {
  models: ModelConfig[];
  onChanged: () => void;
  readOnly?: boolean;
  defaultProvider?: string;
}

export function StepModel({ models, onChanged, readOnly = false, defaultProvider }: StepModelProps) {
  const [editing, setEditing] = useState<ModelConfig | null | "new">(null);
  const [error, setError] = useState<string | null>(null);
  const autoOpened = useRef(false);
  const hasEnabledModel = models.some((model) => model.enabled !== false);

  useEffect(() => {
    if (readOnly || hasEnabledModel || !defaultProvider || autoOpened.current) return;
    autoOpened.current = true;
    setEditing("new");
  }, [defaultProvider, hasEnabledModel, readOnly]);

  async function handleSave(name: string, data: Omit<ModelConfig, "name" | "enabled" | "created_at" | "updated_at">) {
    setError(null);
    try {
      if (editing === "new") await api.models.create(name, data);
      else if (editing) await api.models.update(name, data);
    } catch (e) {
      setError(errorMessage(e));
      throw e;
    }
  }

  async function handleSetDefault(m: ModelConfig) {
    try {
      await api.models.patch(m.name, { is_default: true });
      onChanged();
    } catch (e) {
      setError(errorMessage(e));
    }
  }

  async function handleRemove(name: string) {
    if (!(await confirmAction({ message: `Remove model "${name}"?`, destructive: true, confirmLabel: "Remove" }))) return;
    setError(null);
    try {
      await api.models.delete(name);
      onChanged();
    } catch (e) {
      setError(errorMessage(e));
    }
  }

  if (readOnly) return <ModelReview models={models} />;

  return (
    <StepShell
      icon={<ShieldCheck size={18} />}
      eyebrow="Step 3 · Connect a model"
      title="Let's choose a model"
      description={defaultProvider
        ? `I found your ${defaultProvider} connection and will load its available models for you.`
        : "Choose a model to power our first conversation. You can switch or add more later."}
    >
      <StepTips title="No need to get everything perfect" footer="You can add more models later from Settings → Models.">
        <li>• I&apos;ll use the provider key you just connected.</li>
        <li>• You can fine-tune model settings whenever you like.</li>
      </StepTips>

      {!hasEnabledModel ? (
        <CreateFirstButton
          onClick={() => setEditing("new")}
          label={models.length === 0 ? "Choose my first model" : "Add an enabled model"}
          hint={models.length === 0 ? "I&apos;ll help you find one" : "Your saved models are disabled and can&apos;t start a chat."}
        />
      ) : (
        <div className="space-y-2">
          {models.map((m) => (
            <div
              key={m.name}
              onClick={() => setEditing(m)}
              className="flex items-center gap-3 rounded-xl border border-border bg-surface-3 px-3 py-2.5 cursor-pointer hover:bg-surface-3/70 transition-colors"
            >
              <span className="shrink-0 text-fg-subtle">
                <ProviderLogo name={m.provider} size={22} />
              </span>
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-2">
                  <span className="text-sm font-medium text-fg">{m.name}</span>
                  {m.is_default && <Star size={11} className="shrink-0 fill-yellow-400 text-yellow-700 dark:text-yellow-400" />}
                  <span className="rounded border border-border bg-surface px-1.5 py-0.5 text-[10px] uppercase tracking-wide text-fg-subtle">
                    {m.provider}
                  </span>
                </div>
                <p className="truncate text-[11px] text-fg-faint">{m.model_id}</p>
              </div>
              <div className="flex shrink-0 items-center gap-0.5">
                {!m.is_default && m.enabled !== false && (
                  <RowIconButton title="Set as default chat model" hoverClass="hover:text-yellow-700 dark:hover:text-yellow-400" onClick={() => handleSetDefault(m)}>
                    <Star size={13} />
                  </RowIconButton>
                )}
                <RowIconButton title="Remove" hoverClass="hover:text-red-600 dark:hover:text-red-400" onClick={() => handleRemove(m.name)}>
                  <Trash2 size={13} />
                </RowIconButton>
              </div>
            </div>
          ))}
          <AddAnotherButton label="Add another model" onClick={() => setEditing("new")} />
        </div>
      )}

      {error && <p className="text-xs text-rose-600 dark:text-rose-400">{error}</p>}

      {editing !== null && (
        <ModelEditor
          model={editing === "new" ? undefined : editing}
          initialProvider={editing === "new" ? defaultProvider : undefined}
          autoLoadCatalog={editing === "new" && !!defaultProvider}
          onSave={handleSave}
          onClose={() => {
            setEditing(null);
            onChanged();
          }}
        />
      )}
    </StepShell>
  );
}

function ModelReview({ models }: { models: ModelConfig[] }) {
  return (
    <StepShell
      icon={<ShieldCheck size={18} />}
      eyebrow="Step 3 · Model"
      title="Here's your model"
      description="I'll leave it just as it is. You can change it later in Models settings."
    >
      <div className="space-y-2">
        {models.map((model) => (
          <div key={model.name} className="flex items-center gap-3 rounded-xl border border-border bg-surface-3 px-3 py-2.5">
            <span className="shrink-0 text-fg-subtle"><ProviderLogo name={model.provider} size={22} /></span>
            <div className="min-w-0 flex-1">
              <div className="flex items-center gap-2">
                <span className="truncate text-sm font-medium text-fg">{model.name}</span>
                {model.is_default && <span className="text-[10px] font-medium text-emerald-700 dark:text-emerald-300">Default</span>}
              </div>
              <p className="truncate text-[11px] text-fg-faint">{model.provider} · {model.model_id}</p>
            </div>
          </div>
        ))}
      </div>
    </StepShell>
  );
}
