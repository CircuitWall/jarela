// Attachment spill store: turns inline `image`/`file` ContentParts into
// `image_ref`/`file_ref` parts pointing at `<dataDir>/files/`, so the bytes
// never enter the message row, checkpoint store or warm summariser
// (ADR-0090). Files are content-addressed (`<sha256>.<ext>`) so a re-ingested
// attachment collapses to one file (ADR-0065).

import { promises as fsp, statSync } from "node:fs";
import { extname, join } from "node:path";
import { createHash } from "node:crypto";
import { FILES_DIR, isSafeFileName } from "@/lib/files";
import { shrinkImage, type ShrinkOpts } from "@/lib/attachments/shrink";
import type { ContentPart } from "@/lib/tools/runtime/types";

const MIME_EXT: Record<string, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/jpg": "jpg",
  "image/webp": "webp",
  "image/gif": "gif",
  "image/svg+xml": "svg",
  "image/heic": "heic",
  "image/heif": "heif",
  "image/bmp": "bmp",
  "image/tiff": "tiff",
  "application/pdf": "pdf",
  "application/json": "json",
  "text/plain": "txt",
};

function extForMime(media_type: string): string {
  return MIME_EXT[media_type.toLowerCase()] ?? "bin";
}

function isTextMediaType(media_type: string): boolean {
  return media_type.startsWith("text/") || media_type === "application/json";
}

function safeDisplayName(name: string): string {
  const trimmed = name.trim();
  return trimmed.length > 0 ? trimmed.replace(/[\r\n\t]/g, " ").slice(0, 240) : "attachment";
}

function extForFile(media_type: string, filename?: string): string {
  const fromMime = extForMime(media_type);
  if (fromMime !== "bin") return fromMime;
  const ext = filename ? extname(filename).slice(1).toLowerCase() : "";
  return /^[a-z0-9]{1,12}$/.test(ext) ? ext : "bin";
}

async function writeContentAddressedFile(buf: Buffer, ext: string): Promise<{ name: string; path: string; sha256: string }> {
  const sha256 = createHash("sha256").update(buf).digest("hex");
  const name = `${sha256}.${ext}`;
  if (!isSafeFileName(name)) throw new Error(`spill: unsafe file name ${name}`);
  const abs = join(FILES_DIR, name);

  let exists = false;
  try {
    const s = statSync(abs);
    exists = s.isFile() && s.size === buf.length;
  } catch {
    exists = false;
  }
  if (!exists) await fsp.writeFile(abs, buf);
  // Callers (and the agent) must never rebuild this from FILES_DIR + name.
  return { name, path: abs, sha256 };
}

/**
 * Persist one image blob to the files dir, keyed by its content hash, and
 * return the `image_ref` to store instead. Idempotent. The blob is run
 * through `shrinkImage` first (ADR-0066) so what lands on disk is already
 * vision-sized and transcoded off HEIC/BMP/TIFF; `opts.shrink` overrides it.
 */
export async function spillImageBuffer(
  raw: Buffer,
  media_type: string,
  opts?: { shrink?: ShrinkOpts; filename?: string },
): Promise<Extract<ContentPart, { type: "image_ref" }>> {
  const shrunk = await shrinkImage(raw, media_type, opts?.shrink);
  const { name, sha256 } = await writeContentAddressedFile(shrunk.buf, extForMime(shrunk.media_type));
  const ref: Extract<ContentPart, { type: "image_ref" }> = {
    type: "image_ref",
    media_type: shrunk.media_type,
    name,
    sha256,
    size: shrunk.buf.length,
  };
  if (opts?.filename) ref.filename = safeDisplayName(opts.filename);
  if (shrunk.width) ref.width = shrunk.width;
  if (shrunk.height) ref.height = shrunk.height;
  return ref;
}

export async function spillImagePart(
  part: { type: "image"; media_type: string; data: string },
  opts?: { shrink?: ShrinkOpts; filename?: string },
): Promise<Extract<ContentPart, { type: "image_ref" }>> {
  return spillImageBuffer(Buffer.from(part.data, "base64"), part.media_type, opts);
}

export async function spillFileBuffer(
  raw: Buffer,
  media_type: string,
  filename: string,
): Promise<Extract<ContentPart, { type: "file_ref" }>> {
  const { name, path, sha256 } = await writeContentAddressedFile(raw, extForFile(media_type, filename));
  return {
    type: "file_ref",
    media_type,
    name,
    path,
    filename: safeDisplayName(filename),
    sha256,
    size: raw.length,
  };
}

/**
 * Return a new ContentPart[] with every inline `image`/`file` part replaced
 * by its `image_ref`/`file_ref`; other parts (including refs) pass through.
 *
 * `file.data` is UTF-8 text for text/json attachments (the InputBar reads
 * them with `readAsText`) and base64 otherwise, matching lib/agents/llm.ts.
 */
export async function spillAttachments(
  parts: ContentPart[],
  opts?: { shrink?: ShrinkOpts },
): Promise<ContentPart[]> {
  const out: ContentPart[] = [];
  for (const p of parts) {
    if (p.type === "image") out.push(await spillImagePart(p, opts));
    else if (p.type === "file") {
      const buf = isTextMediaType(p.media_type) ? Buffer.from(p.data, "utf8") : Buffer.from(p.data, "base64");
      out.push(await spillFileBuffer(buf, p.media_type, p.name));
    } else out.push(p);
  }
  return out;
}

function readSpillFile(caller: string, name: string): Promise<Buffer> {
  if (!isSafeFileName(name)) throw new Error(`${caller}: unsafe file name ${name}`);
  return fsp.readFile(join(FILES_DIR, name));
}

/**
 * Read an `image_ref` back off disk at LLM invocation time (`toBaseMessages`
 * in lib/agents/llm.ts); base64 lives only on the provider block. Throws when
 * the file is missing so the caller can surface a clear error instead of a
 * provider 400.
 */
export async function readImageRef(ref: {
  media_type: string;
  name: string;
}): Promise<Buffer> {
  return readSpillFile("readImageRef", ref.name);
}

/** Read a `file_ref` back off disk (newest-turn readout and `view_attachment`, ADR-0090). */
export async function readFileRef(ref: { name: string }): Promise<Buffer> {
  return readSpillFile("readFileRef", ref.name);
}
