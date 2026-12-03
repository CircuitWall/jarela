import { z } from "zod";
import { HARNESS_SECTION_KEYS } from "@/lib/agents/harness/types";

const sectionSchema = z.object({ enabled: z.boolean().optional(), body: z.string().optional() });

export const harnessSectionsSchema = z
  .object(
    Object.fromEntries(
      HARNESS_SECTION_KEYS.map((k) => [k, sectionSchema.optional()]),
    ) as Record<(typeof HARNESS_SECTION_KEYS)[number], z.ZodOptional<typeof sectionSchema>>,
  )
  .partial();
