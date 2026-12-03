// ADR-0090

import { tool } from "@langchain/core/tools";
import { z } from "zod";
import { registerLangChainPackage } from "../packages/langchain-package";
import { readFileRef } from "@/lib/attachments/spill";
import { isSafeFileName } from "@/lib/files";
import { getConfig } from "@/lib/env/config";

function isTextMediaType(media_type: string): boolean {
  return media_type.startsWith("text/") || media_type === "application/json";
}

function clip(text: string, max: number): { value: string; truncated: boolean } {
  if (text.length <= max) return { value: text, truncated: false };
  return { value: text.slice(0, max), truncated: true };
}

export const viewAttachmentTool = tool(
  async ({ name, media_type }) => {
    if (!isSafeFileName(name)) return JSON.stringify({ ok: false, error: `unsafe attachment name: ${name}` });
    if (media_type.startsWith("image/")) {
      return JSON.stringify({
        ok: true,
        kind: "image",
        url: `/api/v1/files/${name}`,
        media_type,
        note: "This only returns the URL — you do not regain visual access to the image's pixels through this tool. Share the URL with the user (e.g. markdown `![alt](url)`) rather than claiming to have looked at it again.",
      });
    }
    try {
      const buf = await readFileRef({ name });
      if (!isTextMediaType(media_type)) {
        return JSON.stringify({
          ok: true,
          kind: "file",
          url: `/api/v1/files/${name}`,
          media_type,
          note: "Binary file — not text-renderable here. Use the URL to point the user at it.",
        });
      }
      const clipped = clip(buf.toString("utf8"), getConfig().filesMaxReadBytes);
      return JSON.stringify({ ok: true, kind: "file", content: clipped.value, truncated: clipped.truncated });
    } catch (err) {
      return JSON.stringify({ ok: false, error: (err as Error).message });
    }
  },
  {
    name: "view_attachment",
    description:
      "Re-surface an image or file attachment that aged out of the live context — use it when a `[image attachment: ...]` / `[file attachment: ...]` placeholder tells you to call it with that placeholder's exact `name` and `media_type`. For files it returns the actual text content again. For images it only returns the URL — this codebase cannot replay image pixels back into a tool result, so calling it does not restore your view of the image.",
    schema: z.object({
      name: z.string().describe("The ref name from the placeholder text, e.g. `3af2e1....png` or `9c01b2....pdf`."),
      media_type: z.string().describe("The media type from the placeholder text, e.g. `image/png` or `text/plain`."),
    }),
  },
);

registerLangChainPackage({ category: "Files", tools: { read: [viewAttachmentTool] } });
