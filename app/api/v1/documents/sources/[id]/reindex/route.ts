import { NextRequest, NextResponse } from "next/server";
import { getDocumentSource } from "@/lib/stores/document-sources";
import { backfillSourceEmbeddings, clearSourceEmbeddings, indexSource } from "@/lib/documents/indexer";
import { isRemoteKind, runRemoteSource } from "@/lib/documents/remote";
import { errorResponse } from "@/lib/api/responses";
import { routeFailureResponse } from "@/lib/api/route-diagnostics";
import { NOT_FOUND_ERRORS } from "@/lib/api/errors";

type Params = { params: Promise<{ id: string }> };

// Manual reindex is uncapped for local folders; remote kinds keep their own per-run caps.
export async function POST(req: NextRequest, { params }: Params) {
  const { id } = await params;
  const source = getDocumentSource(id);
  if (!source) return errorResponse(NOT_FOUND_ERRORS.LEGACY, 404);
  try {
    let stats;
    if (isRemoteKind(source.kind)) {
      stats = await runRemoteSource(source);
      if (stats.error) return errorResponse(stats.error, 502);
      clearSourceEmbeddings(source.id);
      const backfill = await backfillSourceEmbeddings(source.id);
      stats.embedFailed = (stats.embedFailed ?? 0) + backfill.failed;
      stats.embedError ??= backfill.error;
    } else {
      stats = await indexSource(source, { maxFiles: Number.MAX_SAFE_INTEGER, forceReembed: true });
    }
    return NextResponse.json({ source_id: id, stats });
  } catch (err) {
    return routeFailureResponse(req, err, {
      message: "Failed to reindex document source",
      status: 500,
      context: { source_id: id, kind: source.kind },
    });
  }
}
