import { NextResponse, type NextRequest } from "next/server";
import { z } from "zod";
import { startDeviceFlow, pollDeviceFlow, getAuthStatus, clearStoredOAuthToken } from "@/lib/providers/github-copilot-auth";
import { validateBody, errorResponse } from "@/lib/api/responses";
import { errorMessage } from "@/lib/utils/error";

const PutBody = z.object({ device_code: z.string().min(1, "device_code required") });

// GET → auth status. POST → start device flow. PUT → poll `{ device_code }`. DELETE → sign out.
export async function GET() {
  return NextResponse.json(getAuthStatus());
}

export async function POST() {
  try {
    return NextResponse.json(await startDeviceFlow());
  } catch (e) {
    return errorResponse(errorMessage(e), 500);
  }
}

export async function DELETE() {
  return NextResponse.json({ deleted: clearStoredOAuthToken() });
}

export async function PUT(req: NextRequest) {
  const body = await validateBody(req, PutBody);
  if (body instanceof NextResponse) return body;
  try {
    return NextResponse.json(await pollDeviceFlow(body.device_code));
  } catch (e) {
    return errorResponse(errorMessage(e), 500);
  }
}
