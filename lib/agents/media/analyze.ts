import type { ContentPart } from "@/lib/tools/runtime/types";

export type MediaKind = "image" | "pdf" | "audio" | "video";

export interface TurnMediaRef {
  kind: MediaKind;
  name: string;
  media_type: string;
  size?: number;
  sha256?: string;
  width?: number;
  height?: number;
}

export interface TurnMediaAnalysis {
  /** Native media kinds the current turn actually carries. */
  kinds: MediaKind[];
  refs: TurnMediaRef[];
  /** Any non-text part, including text files and arbitrary binaries. */
  hasAttachments: boolean;
}

function mediaKindFor(part: ContentPart): MediaKind | null {
  switch (part.type) {
    case "image":
    case "image_ref":
      return "image";
    case "file":
    case "file_ref": {
      const mediaType = part.media_type.toLowerCase();
      if (mediaType === "application/pdf") return "pdf";
      if (mediaType.startsWith("audio/")) return "audio";
      if (mediaType.startsWith("video/")) return "video";
      return null;
    }
    default:
      return null;
  }
}

function mediaRefFor(part: ContentPart): TurnMediaRef | null {
  const kind = mediaKindFor(part);
  if (!kind) return null;
  if (part.type === "image_ref" || part.type === "file_ref") {
    return {
      kind,
      name: part.name,
      media_type: part.media_type,
      size: part.size,
      sha256: part.sha256,
      width: part.type === "image_ref" ? part.width : undefined,
      height: part.type === "image_ref" ? part.height : undefined,
    };
  }
  if (part.type === "file") {
    return { kind, name: part.name, media_type: part.media_type };
  }
  if (part.type === "image") {
    return { kind, name: part.media_type, media_type: part.media_type };
  }
  return null;
}

export function analyzeTurnMedia(content: string | ContentPart[] | readonly ContentPart[] | undefined): TurnMediaAnalysis {
  if (!content || typeof content === "string") {
    return { kinds: [], refs: [], hasAttachments: false };
  }
  const kinds: MediaKind[] = [];
  const refs: TurnMediaRef[] = [];
  let hasAttachments = false;
  for (const part of content) {
    if (part.type !== "text") hasAttachments = true;
    const kind = mediaKindFor(part);
    if (kind && !kinds.includes(kind)) kinds.push(kind);
    const ref = mediaRefFor(part);
    if (ref) refs.push(ref);
  }
  return { kinds, refs, hasAttachments };
}

/** Media kinds present in provider content parts; used by routing and the gate. */
export function mediaKindsFromParts(parts: readonly ContentPart[] | undefined): MediaKind[] {
  return analyzeTurnMedia(parts).kinds;
}
