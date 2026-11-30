import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import {
  getMcpServer,
  listMcpServers,
  upsertMcpServer,
} from "@/lib/stores/mcp-servers";
import { invalidateMcpTools } from "@/lib/mcp/client";
import { normalizeMcpSpecInput } from "@/lib/mcp/spec-normalize";
import { mcpServerToResponse } from "@/lib/api/serializers";
import { createdResponse, cachedJson, errorResponse, validateBody } from "@/lib/api/responses";

const SpecSchema = z.record(z.string(), z.unknown());

const CreateBody = z.object({
  name: z.string().trim().min(1, "name is required"),
  transport: z.enum(["stdio", "http"], { message: "transport must be 'stdio' or 'http'" }),
  spec: SpecSchema,
  enabled: z.boolean().optional(),
});

export function GET() {
  return cachedJson(listMcpServers().map(mcpServerToResponse), 15);
}

export async function POST(req: NextRequest) {
  const body = await validateBody(req, CreateBody);
  if (body instanceof NextResponse) return body;
  if (getMcpServer(body.name)) {
    return errorResponse(`MCP server "${body.name}" already exists`, 409);
  }
  const normalized = normalizeMcpSpecInput({
    name: body.name,
    transport: body.transport,
    spec: body.spec,
  });
  const row = upsertMcpServer({
    name: body.name,
    transport: normalized.transport,
    spec: normalized.spec as never,
    enabled: body.enabled,
  });
  invalidateMcpTools();
  return createdResponse(mcpServerToResponse(row));
}
