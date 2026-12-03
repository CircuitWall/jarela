// Image shrink helper for the attachment spill pipeline (ADR-0065, ADR-0066).

export interface ShrinkResult {
  buf: Buffer;
  media_type: string;
  width: number;
  height: number;
  passthrough: boolean;
}

export interface ShrinkOpts {
  maxEdge?: number;
  jpegQuality?: number;
  minBytesToTouch?: number;
}

const FORCE_TO_JPEG = new Set([
  "image/heic",
  "image/heif",
  "image/bmp",
  "image/tiff",
]);

const ALWAYS_PASSTHROUGH = new Set([
  "image/svg+xml",
  "image/gif", // frames would be lost on a still re-encode
]);

function passthrough(input: Buffer, mediaType: string, width = 0, height = 0): ShrinkResult {
  return { buf: input, media_type: mediaType, width, height, passthrough: true };
}

export async function shrinkImage(input: Buffer, mediaType: string, opts: ShrinkOpts = {}): Promise<ShrinkResult> {
  const maxEdge = opts.maxEdge ?? 1600;
  const jpegQuality = opts.jpegQuality ?? 85;
  const minBytesToTouch = opts.minBytesToTouch ?? 64 * 1024;
  const mt = mediaType.toLowerCase();

  if (ALWAYS_PASSTHROUGH.has(mt)) return passthrough(input, mediaType);

  let sharpFn: typeof import("sharp").default;
  try {
    sharpFn = (await import("sharp")).default;
  } catch (err) {
    console.warn("[shrink] sharp unavailable, passing image through:", (err as Error).message);
    return passthrough(input, mediaType);
  }

  let meta: import("sharp").Metadata;
  try {
    meta = await sharpFn(input, { failOn: "none" }).metadata();
  } catch (err) {
    console.warn("[shrink] decode failed, passing through:", (err as Error).message);
    return passthrough(input, mediaType);
  }

  const width = meta.width ?? 0;
  const height = meta.height ?? 0;
  const longestEdge = Math.max(width, height);
  const forceJpeg = FORCE_TO_JPEG.has(mt);
  const wantResize = longestEdge > maxEdge;

  if (!forceJpeg && !wantResize && input.length <= minBytesToTouch) return passthrough(input, mediaType, width, height);

  const keepPng = !forceJpeg && (meta.hasAlpha ?? false) && mt === "image/png";
  const outMediaType = keepPng ? "image/png" : "image/jpeg";

  try {
    let pipeline = sharpFn(input, { failOn: "none" });
    if (wantResize) {
      pipeline = pipeline.resize({ width: maxEdge, height: maxEdge, fit: "inside", withoutEnlargement: true });
    }
    pipeline = pipeline.rotate(); // apply EXIF orientation before stripping metadata
    const outBuf = keepPng
      ? await pipeline.png({ compressionLevel: 9, adaptiveFiltering: true }).toBuffer()
      : await pipeline.jpeg({ quality: jpegQuality, mozjpeg: true }).toBuffer();

    if (!forceJpeg && !wantResize && outBuf.length >= input.length) return passthrough(input, mediaType, width, height);

    const outMeta = await sharpFn(outBuf, { failOn: "none" }).metadata().catch(() => meta);
    return {
      buf: outBuf,
      media_type: outMediaType,
      width: outMeta.width ?? width,
      height: outMeta.height ?? height,
      passthrough: false,
    };
  } catch (err) {
    console.warn("[shrink] encode failed, passing through:", (err as Error).message);
    return passthrough(input, mediaType, width, height);
  }
}
