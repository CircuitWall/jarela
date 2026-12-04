"use client";
import { Button } from "@/components/ui/Button";
import { ChevronDown, RotateCcw } from "lucide-react";
import { useMemo, useState } from "react";
import { MarkdownTextarea } from "@/components/ui/MarkdownTextarea";
import { Dialog } from "@/components/ui/Dialog";
import { DialogError, DialogFooter } from "@/components/ui/DialogFooter";
import { TextInput } from "@/components/ui/TextField";
import { useDirty, useDismissGuard } from "@/hooks/useDismissGuard";
import {
  DEFAULT_HARNESS_ID,
  HARNESS_SECTION_KEYS,
  SECTION_DISPLAY,
  type Harness,
  type HarnessIn,
  type HarnessPatch,
  type HarnessSection,
  type HarnessSectionKey,
} from "@/api/types";
import { errorMessage } from "@/lib/utils/error";

interface Props {
  /** Undefined when creating a new custom harness. */
  harness?: Harness;
  /** Built-in harnesses, used as the source for the per-section "reset" button. */
  builtins: Harness[];
  onSave: (input: HarnessIn | HarnessPatch, id?: string) => Promise<void>;
  onClose: () => void;
}

type Sections = Record<HarnessSectionKey, HarnessSection>;

function copySections(source?: Harness): Sections {
  return Object.fromEntries(
    HARNESS_SECTION_KEYS.map((k) => [k, source ? { ...source.sections[k] } : { enabled: true, body: "" }]),
  ) as Sections;
}

export function HarnessEditor({ harness, builtins, onSave, onClose }: Props) {
  const isEdit = !!harness;
  const [name, setName] = useState(harness?.name ?? "");
  const [description, setDescription] = useState(harness?.description ?? "");
  // New harnesses start from the built-in default so there is something to edit.
  const [sections, setSections] = useState<Sections>(() =>
    copySections(harness ?? builtins.find((b) => b.id === DEFAULT_HARNESS_ID) ?? builtins[0]));
  const [openSection, setOpenSection] = useState<HarnessSectionKey | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const dirty = useDirty({ name, description, sections });
  const requestClose = useDismissGuard({ dirty, busy: saving, onClose });
  const builtinDefault = useMemo(() => builtins.find((b) => b.id === DEFAULT_HARNESS_ID), [builtins]);

  function patchSection(key: HarnessSectionKey, patch: Partial<HarnessSection>) {
    setSections((prev) => ({ ...prev, [key]: { ...prev[key], ...patch } }));
  }

  function resetSection(key: HarnessSectionKey) {
    if (!builtinDefault) return;
    patchSection(key, { ...builtinDefault.sections[key] });
  }

  async function handleSave() {
    setError(null);
    if (!name.trim()) { setError("Name is required"); return; }
    setSaving(true);
    try {
      await onSave({ name: name.trim(), description: description.trim() || undefined, sections }, harness?.id);
      onClose();
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setSaving(false);
    }
  }

  return (
    <Dialog
      open
      onClose={requestClose}
      title={isEdit ? `Edit harness — ${harness?.name}` : "New harness"}
      size="xl"
      align="top"
      footer={<DialogFooter onCancel={requestClose} onDiscard={onClose} dirty={dirty} canSave={!isEdit || dirty} onSave={handleSave} saving={saving} />}
    >
      <div className="grid grid-cols-1 gap-3">
        <label className="block">
          <span className="text-xs text-fg-subtle mb-1 block">Name</span>
          <TextInput value={name} onChange={(e) => setName(e.target.value)} placeholder="e.g. strict-citation" maxLength={120} />
        </label>
        <label className="block">
          <span className="text-xs text-fg-subtle mb-1 block">Description</span>
          <TextInput value={description} onChange={(e) => setDescription(e.target.value)} placeholder="Shown in the picker" maxLength={500} />
        </label>
      </div>

      <div className="space-y-2">
        <p className="text-xs text-fg-subtle">Sections</p>
        {HARNESS_SECTION_KEYS.map((key) => {
          const section = sections[key];
          const display = SECTION_DISPLAY[key];
          const isOpen = openSection === key;
          return (
            <div key={key} className="border border-border rounded-lg bg-surface-3 overflow-hidden">
              <div className="flex items-center gap-2 px-3 py-2">
                <input
                  type="checkbox"
                  className="rounded border-border"
                  checked={section.enabled}
                  onChange={(e) => patchSection(key, { enabled: e.target.checked })}
                  onClick={(e) => e.stopPropagation()}
                />
                <button
                  type="button"
                  onClick={() => setOpenSection(isOpen ? null : key)}
                  className="flex-1 flex items-center gap-2 text-left min-w-0"
                >
                  <ChevronDown size={12} className={`shrink-0 transition-transform ${isOpen ? "rotate-0" : "-rotate-90"}`} />
                  <div className="min-w-0">
                    <p className="text-xs font-medium text-fg truncate">{display.title}</p>
                    <p className="text-[11px] text-fg-faint truncate">{display.hint}</p>
                  </div>
                </button>
                {builtinDefault && (
                  <Button
                    variant="ghost"
                    size="icon"
                    className="shrink-0"
                    onClick={() => resetSection(key)}
                    title="Reset to built-in default"
                  >
                    <RotateCcw size={11} />
                  </Button>
                )}
              </div>
              {isOpen && (
                <div className="px-3 pb-3">
                  <MarkdownTextarea
                    className="w-full bg-surface text-fg text-xs rounded px-2 py-1.5 border border-border focus:outline-none focus:ring-1 focus:ring-accent resize-y"
                    value={section.body}
                    onChange={(body) => patchSection(key, { body })}
                    rows={10}
                    monospace
                    placeholder="Section body…"
                  />
                </div>
              )}
            </div>
          );
        })}
      </div>

      <DialogError message={error} />
    </Dialog>
  );
}
