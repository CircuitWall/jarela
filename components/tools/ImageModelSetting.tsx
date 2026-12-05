"use client";

import { useEffect, useState } from "react";
import { api } from "@/api/client";
import { Field } from "@/components/ui/Field";
import { Select } from "@/components/ui/Select";
import {
  GOOGLE_IMAGE_MODELS,
  withSavedImageModel,
  type ImageCatalogModel,
  type ImageProvider,
} from "@/lib/tools/web/image-catalog";
import { errorMessage } from "@/lib/utils/error";

const PROVIDER_LABEL: Record<ImageProvider, string> = {
  google: "Google",
  openrouter: "OpenRouter",
};

const PROVIDER_VAR = "JARELA_IMAGE_PROVIDER";
const MODEL_VAR = "JARELA_IMAGE_MODEL";

interface Props {
  provider: string;
  model: string;
  save: (updates: readonly { name: string; value: string | null }[]) => Promise<void>;
  onStatus: (message: string | null) => void;
  onError: (message: string | null) => void;
}

function normalizeProvider(value: string): ImageProvider {
  return value === "openrouter" ? "openrouter" : "google";
}

function splitSelection(value: string): { provider: ImageProvider; id: string } {
  const [head, ...rest] = value.split(":");
  return { provider: normalizeProvider(head), id: rest.join(":") };
}

/** Global image backend/model selector driven by the live capability catalog. */
export function ImageModelSetting({ provider, model, save, onStatus, onError }: Props) {
  const [models, setModels] = useState<ImageCatalogModel[]>([...GOOGLE_IMAGE_MODELS]);
  const [catalogError, setCatalogError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    let cancelled = false;
    void api.images.models()
      .then((res) => {
        if (cancelled) return;
        setModels(res.models);
        setCatalogError(res.error ?? null);
      })
      .catch((err) => {
        if (!cancelled) setCatalogError(errorMessage(err));
      });
    return () => { cancelled = true; };
  }, []);

  const selectedProvider = normalizeProvider(provider);
  const selectedId = model.trim();
  const rows = withSavedImageModel(models, selectedProvider, selectedId);
  const byProvider = (id: ImageProvider) => rows.filter((row) => row.provider === id);

  async function onChange(value: string): Promise<void> {
    const next = splitSelection(value);
    setSaving(true);
    onError(null);
    onStatus(null);
    try {
      await save([
        { name: PROVIDER_VAR, value: next.provider },
        { name: MODEL_VAR, value: next.id },
      ]);
      onStatus(`Saved image default: ${PROVIDER_LABEL[next.provider]}${next.id ? ` · ${next.id}` : " backend default"}.`);
    } catch (err) {
      onError(errorMessage(err));
    } finally {
      setSaving(false);
    }
  }

  async function reset(): Promise<void> {
    setSaving(true);
    onError(null);
    onStatus(null);
    try {
      await save([
        { name: PROVIDER_VAR, value: null },
        { name: MODEL_VAR, value: null },
      ]);
      onStatus("Reset the image default to the backend default.");
    } catch (err) {
      onError(errorMessage(err));
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="rounded-lg border border-border/60 bg-surface p-2.5">
      <div className="flex items-center gap-2 flex-wrap">
        <code className="text-[11px] text-fg font-mono">generate_image default</code>
        <span className="ml-auto text-[10px] text-fg-faint">global</span>
      </div>
      <p className="mt-1 text-[11px] text-fg-muted">
        Model used when a call does not name one. Google models need the Google integration;
        OpenRouter models need the OpenRouter integration. Saved models stay selectable when
        discovery is unavailable.
      </p>
      <div className="mt-2 flex items-end gap-2">
        <div className="flex-1">
          <Field label="Default image model">
            <Select
              value={`${selectedProvider}:${selectedId}`}
              onChange={(event) => { void onChange(event.target.value); }}
              disabled={saving}
            >
              {selectedId === "" && (
                <option value={`${selectedProvider}:`}>
                  {PROVIDER_LABEL[selectedProvider]} backend default
                </option>
              )}
              <optgroup label="Google">
                {byProvider("google").map((row) => (
                  <option key={`google:${row.id}`} value={`google:${row.id}`}>{row.id} — {row.label}</option>
                ))}
              </optgroup>
              <optgroup label="OpenRouter">
                {byProvider("openrouter").map((row) => (
                  <option key={`openrouter:${row.id}`} value={`openrouter:${row.id}`}>{row.id} — {row.label}</option>
                ))}
              </optgroup>
            </Select>
          </Field>
        </div>
        <button
          type="button"
          onClick={() => { void reset(); }}
          disabled={saving}
          className="mb-0.5 rounded border border-border px-2 py-1 text-[11px] text-fg-muted disabled:opacity-50"
        >
          Reset
        </button>
      </div>
      {catalogError && (
        <p className="mt-1 text-[11px] text-amber-700 dark:text-amber-300">
          Some models could not be discovered: {catalogError}
        </p>
      )}
    </div>
  );
}
