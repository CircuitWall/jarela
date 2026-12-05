import { NextRequest, NextResponse } from "next/server";
import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import { fileAbsPath } from "@/lib/files";

type Params = { params: Promise<{ name: string }> };

const MIME: Record<string, string> = {
  ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".webp": "image/webp", ".gif": "image/gif",
  ".svg": "image/svg+xml", ".pdf": "application/pdf", ".txt": "text/plain; charset=utf-8",
  ".html": "text/html; charset=utf-8", ".json": "application/json",
  ".wav": "audio/wav", ".mp3": "audio/mpeg", ".ogg": "audio/ogg",
};

// Streams tool-produced files; fileAbsPath's strict name regex keeps it path-traversal safe.
export async function GET(req: NextRequest, { params }: Params) {
  return serve(req, await params, "GET");
}

export async function HEAD(req: NextRequest, { params }: Params) {
  return serve(req, await params, "HEAD");
}

async function serve(req: NextRequest, { name }: { name: string }, method: "GET" | "HEAD") {
  const abs = fileAbsPath(name);
  if (!abs) return new NextResponse("invalid name", { status: 400 });
  let s;
  try {
    s = await stat(abs);
  } catch {
    return new NextResponse("not found", { status: 404 });
  }
  if (!s.isFile()) return new NextResponse("not found", { status: 404 });

  const lastModified = new Date(s.mtimeMs).toUTCString();
  const etag = `"${s.size.toString(16)}-${Math.floor(s.mtimeMs).toString(16)}"`;

  const ifNoneMatch = req.headers.get("if-none-match");
  const ifModifiedSince = req.headers.get("if-modified-since");
  if (ifNoneMatch === etag || (ifModifiedSince && new Date(ifModifiedSince).getTime() >= s.mtimeMs - 1000)) {
    return new NextResponse(null, { status: 304, headers: { ETag: etag, "Last-Modified": lastModified } });
  }

  // iOS Safari/QuickLook probe images with Range and expect 206, not 200.
  const range = req.headers.get("range");
  let start = 0;
  let end = s.size - 1;
  let status = 200;
  if (range) {
    const m = /^bytes=(\d*)-(\d*)$/.exec(range.trim());
    if (m) {
      const a = m[1] ? Number(m[1]) : NaN;
      const b = m[2] ? Number(m[2]) : NaN;
      if (Number.isFinite(a)) {
        start = a;
        if (Number.isFinite(b)) end = b;
      } else if (Number.isFinite(b)) {
        start = s.size - b;
      }
      // Clamp windows past the end of small files instead of rejecting (RFC 9110).
      start = Math.max(0, start);
      end = Math.min(end, s.size - 1);
      if (start > end) {
        return new NextResponse(null, { status: 416, headers: { "Content-Range": `bytes */${s.size}`, "Accept-Ranges": "bytes" } });
      }
      status = 206;
    }
  }

  const length = end - start + 1;
  const headers: Record<string, string> = {
    "Content-Type": MIME[name.slice(name.lastIndexOf(".")).toLowerCase()] ?? "application/octet-stream",
    "Content-Length": String(length),
    "Accept-Ranges": "bytes",
    "Cache-Control": "public, max-age=31536000, immutable",
    "Last-Modified": lastModified,
    ETag: etag,
  };
  if (status === 206) headers["Content-Range"] = `bytes ${start}-${end}/${s.size}`;

  if (method === "HEAD") return new NextResponse(null, { status, headers });

  const nodeStream = createReadStream(abs, { start, end });
  // Hand-rolled instead of `Readable.toWeb`, which throws ERR_INVALID_STATE as an
  // uncaughtException when a client aborts mid-stream (nodejs/node#46540, #49936).
  const webStream = new ReadableStream<Uint8Array>({
    start(controller) {
      let closed = false;
      const cleanup = () => {
        closed = true;
        nodeStream.removeAllListeners("data");
        nodeStream.removeAllListeners("end");
        nodeStream.removeAllListeners("error");
      };
      nodeStream.on("data", (chunk: Buffer) => {
        if (closed) return;
        try {
          controller.enqueue(new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength));
        } catch {
          cleanup();
          nodeStream.destroy();
        }
      });
      nodeStream.on("end", () => {
        if (closed) return;
        cleanup();
        try { controller.close(); } catch { /* already closed */ }
      });
      nodeStream.on("error", (err) => {
        if (closed) return;
        cleanup();
        try { controller.error(err); } catch { /* already closed */ }
      });
    },
    cancel() {
      nodeStream.destroy();
    },
  });
  return new NextResponse(webStream, { status, headers });
}

