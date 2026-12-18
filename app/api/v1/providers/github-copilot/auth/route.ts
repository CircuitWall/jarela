import { NextResponse, type NextRequest } from "next/server";
import { z } from "zod";
import { startDeviceFlow, pollDeviceFlow, getAuthStatus, clearStoredOAuthToken } from "@/lib/providers/github-copilot-auth";
import { validateBody } from "@/lib/api/responses";
import { routeFailureResponse } from "@/lib/api/route-diagnostics";

const PutBody = z.object({ device_code: z.string().min(1, "device_code required") });

// GET → auth status. POST → start device flow. PUT → poll `{ device_code }`. DELETE → sign out.
export async function GET() {
  return NextResponse.json(getAuthStatus());
}

export async function POST(req: NextRequest) {
  try {
    return NextResponse.json(await startDeviceFlow());
  } catch (err) {
    return routeFailureResponse(req, err, {
      message: "Failed to start GitHub Copilot sign-in",
      status: 500,
    });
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
  } catch (err) {
    return routeFailureResponse(req, err, {
      message: "Failed to complete GitHub Copilot sign-in",
      status: 500,
    });
  }
}
