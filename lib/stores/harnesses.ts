import { randomUUID } from "node:crypto";
import { withDbTransaction } from "@/lib/db/transaction";
import { deleteSetting, readJsonSetting, writeJsonSetting } from "./app-settings-json";
import { runSql } from "./sql";
import {
  CUSTOM_HARNESS_ID_PREFIX,
  DEFAULT_HARNESS_ID,
  HARNESS_SECTION_KEYS,
  type Harness,
  type HarnessSection,
  type HarnessSectionKey,
  isBuiltinHarnessId,
} from "@/lib/agents/harness/types";
import { BUILTIN_HARNESSES, getBuiltinHarness } from "@/lib/agents/harness/presets";

const CUSTOMS_KEY = "harnesses";
const DEFAULT_KEY = "default_harness_id";

const now = () => new Date().toISOString();

function sanitizeSections(input: unknown): Harness["sections"] {
  const out = {} as Harness["sections"];
  const obj = (input ?? {}) as Partial<Record<HarnessSectionKey, Partial<HarnessSection>>>;
  for (const k of HARNESS_SECTION_KEYS) {
    const s = obj[k] ?? { enabled: true, body: "" };
    out[k] = { enabled: s.enabled !== false, body: typeof s.body === "string" ? s.body : "" };
  }
  return out;
}

function listCustomHarnesses(): Harness[] {
  const raw = readJsonSetting<unknown[]>(CUSTOMS_KEY);
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((item): Harness[] => {
    const obj = (item && typeof item === "object" ? item : {}) as Partial<Harness>;
    if (typeof obj.id !== "string" || !obj.id.startsWith(CUSTOM_HARNESS_ID_PREFIX) || typeof obj.name !== "string") return [];
    const description = typeof obj.description === "string" ? obj.description : undefined;
    return [{ id: obj.id, name: obj.name, description, builtin: false, sections: sanitizeSections(obj.sections) }];
  });
}

const writeCustomHarnesses = (list: Harness[]) => writeJsonSetting(CUSTOMS_KEY, list);

export function listAllHarnesses(): Harness[] {
  return [...BUILTIN_HARNESSES, ...listCustomHarnesses()];
}

export function getHarness(id: string): Harness | null {
  if (isBuiltinHarnessId(id)) return getBuiltinHarness(id) ?? null;
  return listCustomHarnesses().find((h) => h.id === id) ?? null;
}

export function getDefaultHarnessId(): string {
  const raw = readJsonSetting<string>(DEFAULT_KEY);
  return typeof raw === "string" && raw.length > 0 ? raw : DEFAULT_HARNESS_ID;
}

export function setDefaultHarnessId(id: string): string {
  if (!getHarness(id)) throw new Error(`unknown harness id: ${id}`);
  if (id === DEFAULT_HARNESS_ID) {
    deleteSetting(DEFAULT_KEY);
    return DEFAULT_HARNESS_ID;
  }
  writeJsonSetting(DEFAULT_KEY, id);
  return id;
}

export interface CreateHarnessInput {
  name: string;
  description?: string;
  sections: Partial<Record<HarnessSectionKey, Partial<HarnessSection>>>;
}

export function createCustomHarness(input: CreateHarnessInput): Harness {
  const id = `${CUSTOM_HARNESS_ID_PREFIX}${randomUUID()}`;
  const harness: Harness = {
    id,
    name: input.name.trim() || "Untitled harness",
    description: input.description?.trim() || undefined,
    builtin: false,
    sections: sanitizeSections(input.sections),
  };
  writeCustomHarnesses([...listCustomHarnesses(), harness]);
  return harness;
}

export interface UpdateHarnessInput {
  name?: string;
  description?: string;
  sections?: Partial<Record<HarnessSectionKey, Partial<HarnessSection>>>;
}

export function updateCustomHarness(id: string, input: UpdateHarnessInput): Harness | null {
  if (isBuiltinHarnessId(id)) return null;
  const list = listCustomHarnesses();
  const idx = list.findIndex((h) => h.id === id);
  if (idx === -1) return null;
  const prev = list[idx];
  const next: Harness = {
    ...prev,
    name: input.name !== undefined ? (input.name.trim() || prev.name) : prev.name,
    description: input.description !== undefined ? (input.description.trim() || undefined) : prev.description,
    sections: input.sections ? sanitizeSections({ ...prev.sections, ...input.sections }) : prev.sections,
  };
  list[idx] = next;
  writeCustomHarnesses(list);
  return next;
}

export function deleteCustomHarness(id: string): boolean {
  if (isBuiltinHarnessId(id)) return false;
  return withDbTransaction(() => {
    const list = listCustomHarnesses();
    const next = list.filter((h) => h.id !== id);
    if (next.length === list.length) return false;
    writeCustomHarnesses(next);
    runSql("UPDATE agent_configs SET harness_id=NULL, updated_at=? WHERE harness_id=?", now(), id);
    if (getDefaultHarnessId() === id) deleteSetting(DEFAULT_KEY);
    return true;
  });
}
