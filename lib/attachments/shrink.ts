// Image shrink helper for the attachment spill pipeline (ADR-0065, ADR-0066).
// Provider vision encoders downsample to a fixed grid anyway (Anthropic
// ~1568px, OpenAI ~2048px, Gemini ~3072px), so shipping a full-size photo only
// costs upload latency, tokens and disk. Runs at ingest inside
// `spillImagePart` so every ref on disk starts already resized.

export interface ShrinkResult {
  buf: Buffer;
  media_type: string;
  width: number;
  height: number;
  /** True if the original buffer was returned unchanged. */
  passthrough: boolean;
}

export interface ShrinkOpts {
  /** Longest side after resize (px). Default 1600. */
  maxEdge?: number;
  /** JPEG re-encode quality (1..100). Default 85. */
  jpegQuality?: number;
  /** Skip inputs this small: not worth an encoder round trip. Default 64 KB. */
  minBytesToTouch?: number;
}

// Providers reject or misrender these — always transcode to JPEG.
const FORCE_TO_JPEG = new Set([
  "image/heic",
  "image/heif",
  "image/bmp",
  "image/tiff",
]);

// Formats where we always keep the source bytes as-is: vector or animated.
const ALWAYS_PASSTHROUGH = new Set([
  "image/svg+xml",
  "image/gif", // frames would be lost on a still re-encode
]);

/**
 * Resize and re-encode an image if doing so shrinks the payload without
 * losing meaningful information. Preserves alpha (stays PNG), converts
 * HEIC/BMP/TIFF to JPEG, leaves SVG/GIF untouched.
 *
 * Never throws — a decode failure returns the input unchanged so the
 * caller can still spill something rather than lose the attachment.
 */
function passthrough(input: Buffer, mediaType: string, width = 0, height = 0): ShrinkResult {
  return { buf: input, media_type: mediaType, width, height, passthrough: true };
}

export async function shrinkImage(
  input: Buffer,
  mediaType: string,
  opts: ShrinkOpts = {},
): Promise<ShrinkResult> {
  const maxEdge = opts.maxEdge ?? 1600;
  const jpegQuality = opts.jpegQuality ?? 85;
  const minBytesToTouch = opts.minBytesToTouch ?? 64 * 1024;
  const mt = mediaType.toLowerCase();

  if (ALWAYS_PASSTHROUGH.has(mt)) {
    return passthrough(input, mediaType);
  }

  // Dynamic import: sharp loads a native binary; don't pay for it on
  // installs that never ingest an image.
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

  // Early bail-out: tiny file, in-bounds, and no forced transcode.
  if (!forceJpeg && !wantResize && input.length <= minBytesToTouch) {
    return passthrough(input, mediaType, width, height);
  }

  // Preserve alpha by keeping PNG when the source has it — dropping to
  // JPEG would flatten transparent regions to black.
  const keepPng = !forceJpeg && (meta.hasAlpha ?? false) && mt === "image/png";
  const outMediaType = keepPng ? "image/png" : "image/jpeg";

  try {
    let pipeline = sharpFn(input, { failOn: "none" });
    if (wantResize) {
      pipeline = pipeline.resize({ width: maxEdge, height: maxEdge, fit: "inside", withoutEnlargement: true });
    }
    // Strip EXIF (may contain location) and re-encode.
    pipeline = pipeline.rotate(); // apply EXIF orientation before stripping metadata
    const outBuf = keepPng
      ? await pipeline.png({ compressionLevel: 9, adaptiveFiltering: true }).toBuffer()
      : await pipeline.jpeg({ quality: jpegQuality, mozjpeg: true }).toBuffer();

    // mozjpeg can grow an already-optimised JPEG; keep the original unless a
    // format change or resize was required.
    if (!forceJpeg && !wantResize && outBuf.length >= input.length) {
      return passthrough(input, mediaType, width, height);
    }

    // Re-read metadata for the exact output dimensions.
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
