// `DELETE /api/v1/security/devices/{id}` (ADR-0155): revoke one device for screen unlock. Loopback
// only and UI-internal, so it carries no public marker and is not part of docs/api.md.

import { revokeDevice } from "@/lib/stores/screen-unlock-devices";
import { loopbackOnly } from "@/lib/api/local-execution-guard";
import { notFoundResponse } from "@/lib/api/responses";

export async function DELETE(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const refused = loopbackOnly(req);
  if (refused) return refused;
  const { id } = await params;
  if (!revokeDevice(id)) return notFoundResponse();
  return new Response(null, { status: 204 });
}
