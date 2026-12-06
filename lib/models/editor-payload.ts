import type { ModelConfig } from "@/api/types";
import { normalizeUserTags } from "@/lib/providers/model-tags";

export interface ModelEditorFormInput {
  name: string;
  provider: string;
  model_id: string;
  api_key: string;
  base_url: string;
  extra_headers: string;
  temperature: string;
  max_tokens: string;
  context_window_tokens: string;
  openai_web_search?: boolean;
  tags?: string;
  is_default: boolean;
  credential_id?: string | null;
}

export type ModelEditorPayload = Omit<ModelConfig, "name" | "enabled" | "created_at" | "updated_at">;

export type BuildResult =
  | { ok: true; name: string; payload: ModelEditorPayload }
  | { ok: false; error: string };

function toNumberOrUndefined(s: string): number | undefined {
  const t = s.trim();
  if (!t) return undefined;
  const n = Number(t);
  return Number.isFinite(n) ? n : undefined;
}

export function buildModelEditorPayload(input: ModelEditorFormInput): BuildResult {
  const name = input.name.trim();
  const model_id = input.model_id.trim();
  if (!name || !model_id) return { ok: false, error: "Name and model ID are required" };

  let parsed_headers: Record<string, string> | undefined;
  if (input.extra_headers.trim()) {
    try {
      const parsed = JSON.parse(input.extra_headers);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        return { ok: false, error: "Extra headers must be a JSON object" };
      }
      parsed_headers = parsed as Record<string, string>;
    } catch {
      return { ok: false, error: "Extra headers must be valid JSON" };
    }
  }

  const params: ModelConfig["params"] = {};
  if (input.api_key) params.api_key = input.api_key;
  if (input.base_url) params.base_url = input.base_url;
  if (parsed_headers) params.extra_headers = parsed_headers;

  const temp = toNumberOrUndefined(input.temperature);
  if (temp !== undefined) params.temperature = temp;

  const maxT = toNumberOrUndefined(input.max_tokens);
  if (maxT !== undefined) params.max_tokens = maxT;

  const win = toNumberOrUndefined(input.context_window_tokens);
  if (win !== undefined && win > 0) params.context_window_tokens = Math.floor(win);

  if (input.provider === "openai") params.openai_web_search = input.openai_web_search === true;

  if (input.tags !== undefined) {
    const raw = input.tags.split(",").map((tag) => tag.trim()).filter(Boolean);
    const tags = normalizeUserTags(raw);
    if (raw.length > 0 && tags.length === 0) {
      return { ok: false, error: "Tags must be lowercase words using letters, numbers, :, _, or -." };
    }
    // Always persist the field when the editor supplied it: an empty list must
    // clear previously saved tags instead of leaving them in merged params.
    params.tags = tags;
  }

  const payload = { provider: input.provider, model_id, params, is_default: input.is_default, credential_id: input.credential_id ?? null };
  return { ok: true, name, payload };
}
