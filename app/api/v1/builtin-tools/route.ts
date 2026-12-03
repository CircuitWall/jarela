import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { registeredTools, registeredCategory, BUILTIN_CATEGORIES, type BuiltinCategory } from "@/lib/tools/runtime/registry";
import { disabledCategories, isCategoryEnabled, setCategoryEnabled } from "@/lib/stores/builtin-tools";
import { errorResponse, validateBody } from "@/lib/api/responses";

const ALL_VALID_CATEGORIES = new Set<string>(BUILTIN_CATEGORIES);

function listCategories() {
  const disabled = disabledCategories();
  const byCat = new Map<BuiltinCategory, string[]>();
  for (const t of registeredTools()) {
    const cat = registeredCategory(t.name);
    if (!cat) continue;
    const arr = byCat.get(cat) ?? [];
    arr.push(t.name);
    byCat.set(cat, arr);
  }
  return Array.from(byCat, ([category, names]) => ({
    category,
    enabled: !disabled.has(category),
    toolCount: names.length,
    toolNames: names.sort(),
  })).sort((a, b) => a.category.localeCompare(b.category));
}

export async function GET() {
  return NextResponse.json(listCategories());
}

const PatchSchema = z.object({ category: z.string(), enabled: z.boolean() });

export async function PATCH(req: NextRequest) {
  const parsed = await validateBody(req, PatchSchema);
  if (parsed instanceof NextResponse) return parsed;
  const { category, enabled } = parsed;
  if (!ALL_VALID_CATEGORIES.has(category)) return errorResponse(`unknown category: ${category}`);
  setCategoryEnabled(category as BuiltinCategory, enabled);
  const actual = isCategoryEnabled(category as BuiltinCategory);
  if (actual !== enabled) return errorResponse(`category "${category}" cannot be disabled`, 400);
  return NextResponse.json({ category, enabled: actual });
}
