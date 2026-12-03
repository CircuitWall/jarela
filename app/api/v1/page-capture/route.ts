/** @public — `POST /api/v1/page-capture` (+ CORS `OPTIONS`): extension page upload. See `docs/api.md`. */

import { handlePageCapture, handlePageCaptureOptions } from "@/lib/api/page-capture";

export const POST = handlePageCapture;
export const OPTIONS = handlePageCaptureOptions;
