import { atlassianFetch, type AtlassianAuth } from "../shared";

export interface JiraFieldSchema { type: string; items?: string; custom?: string }
export interface JiraFieldDef { id: string; name: string; custom: boolean; schema?: JiraFieldSchema }

const FIELD_CACHE_TTL_MS = 60 * 60 * 1000;
const fieldCache = new Map<string, { fields: JiraFieldDef[]; loaded: number }>();

export async function loadJiraFields(auth: AtlassianAuth): Promise<JiraFieldDef[] | { error: string }> {
  const cacheKey = auth.url ?? (auth.cloudId ? `cloud:${auth.cloudId}` : "");
  const cached = fieldCache.get(cacheKey);
  if (cached && Date.now() - cached.loaded < FIELD_CACHE_TTL_MS) return cached.fields;
  const data = await atlassianFetch(auth, "/rest/api/3/field") as
    | Array<{ id: string; name: string; custom: boolean; schema?: JiraFieldSchema }>
    | { error?: string };
  if (!Array.isArray(data)) return data as { error: string };
  const fields = data.map((field) => ({ id: field.id, name: field.name, custom: field.custom, schema: field.schema }));
  fieldCache.set(cacheKey, { fields, loaded: Date.now() });
  return fields;
}

// Jira Cloud rejects a bare string/array-of-strings for "option" (single
// select) and "option"-item arrays (multi select / checkboxes) custom
// fields with "Specify a valid 'id' or 'name' for <field>" — it needs
// {value: "<label>"} (or {id}), same for each array entry. Every other
// field type (text, number, date, user, …) already accepts what the
// caller sends, so this only touches option-shaped fields, and only when
// the caller passed a raw string rather than already-shaped {id}/{value}.
export function coerceCustomFieldValue(fieldDef: JiraFieldDef | undefined, value: unknown): unknown {
  const schema = fieldDef?.schema;
  if (!schema) return value;
  if (schema.type === "option" && typeof value === "string") {
    return { value };
  }
  if (schema.type === "array" && schema.items === "option" && Array.isArray(value)) {
    return value.map((item) => (typeof item === "string" ? { value: item } : item));
  }
  return value;
}

export function resolveCustomFieldNames(
  inputs: string[],
  fields: JiraFieldDef[],
): { resolved: Array<{ input: string; id: string; name: string }>; unresolved: string[] } {
  const byId = new Map<string, JiraFieldDef>();
  const byName = new Map<string, JiraFieldDef>();
  for (const field of fields) {
    byId.set(field.id, field);
    byName.set(field.name.toLowerCase(), field);
  }
  const resolved: Array<{ input: string; id: string; name: string }> = [];
  const unresolved: string[] = [];
  for (const input of inputs) {
    const trimmed = input.trim();
    const hit = byId.get(trimmed) ?? byName.get(trimmed.toLowerCase());
    if (hit) resolved.push({ input, id: hit.id, name: hit.name });
    else unresolved.push(input);
  }
  return { resolved, unresolved };
}

export function extractFieldValue(raw: unknown, renderedHTML: unknown): unknown {
  if (typeof renderedHTML === "string" && renderedHTML.length > 0) return stripHtml(renderedHTML);
  if (raw == null) return null;
  if (typeof raw === "string" || typeof raw === "number" || typeof raw === "boolean") return raw;
  if (Array.isArray(raw)) return raw.map(coerceItem);
  if (typeof raw === "object") {
    const obj = raw as Record<string, unknown>;
    if (obj.type === "doc" && Array.isArray(obj.content)) return simplifyADF(obj);
    if (typeof obj.value === "string") return obj.value;
    if (typeof obj.displayName === "string") return obj.displayName;
    if (typeof obj.name === "string") return obj.name;
    return obj;
  }
  return raw;
}

function coerceItem(item: unknown): unknown {
  if (!item || typeof item !== "object") return item;
  const obj = item as Record<string, unknown>;
  if (typeof obj.value === "string") return obj.value;
  if (typeof obj.name === "string") return obj.name;
  if (typeof obj.displayName === "string") return obj.displayName;
  return obj;
}

function stripHtml(html: string): string {
  return html
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/p>/gi, "\n\n")
    .replace(/<\/li>/gi, "\n")
    .replace(/<li[^>]*>/gi, "• ")
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&#39;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

export function textToADF(text: string): unknown {
  type ADFNode = { type: string; text?: string };
  return {
    type: "doc",
    version: 1,
    content: text.split(/\n\n+/).map((paragraph) => ({
      type: "paragraph",
      content: paragraph.split("\n").flatMap<ADFNode>((line, index) =>
        index === 0
          ? [{ type: "text", text: line }]
          : [{ type: "hardBreak" }, { type: "text", text: line }],
      ),
    })),
  };
}

export function simplifyADF(adf: unknown): string {
  if (!adf || typeof adf !== "object") return typeof adf === "string" ? adf : "";
  const output: string[] = [];
  walk(adf);
  return output.join("").trim();

  function walk(node: unknown): void {
    if (!node || typeof node !== "object") return;
    const current = node as Record<string, unknown>;
    if (current.type === "text" && typeof current.text === "string") output.push(current.text);
    if (current.type === "hardBreak") output.push("\n");
    if (current.type === "paragraph") { walkChildren(current.content); output.push("\n\n"); }
    else if (current.type === "bulletList" || current.type === "orderedList") walkChildren(current.content);
    else if (current.type === "listItem") { output.push("• "); walkChildren(current.content); }
    else walkChildren(current.content);
  }

  function walkChildren(children: unknown): void {
    if (Array.isArray(children)) for (const child of children) walk(child);
  }
}
