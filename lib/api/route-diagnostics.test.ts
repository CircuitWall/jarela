import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { installConsolePatch, recentEntries, _resetLogSink } from "@/lib/logging/sink";
import { REQUEST_ID_HEADER } from "@/api/error-presentation";
import { routeFailureResponse } from "./route-diagnostics";

beforeEach(() => {
  _resetLogSink();
  installConsolePatch();
});

afterEach(() => {
  _resetLogSink();
});

describe("routeFailureResponse", () => {
  it("returns the safe error response and logs a correlated structured diagnostic", async () => {
    const req = new Request("http://localhost/api/v1/dependencies?target=tool:web_search", {
      method: "GET",
      headers: { [REQUEST_ID_HEADER]: "req-route1234" },
    });
    const response = routeFailureResponse(req, new Error("synthetic resolution failure"), {
      message: "dependency resolution failed",
      status: 500,
      code: "dependency_resolution_failed",
      context: { target: "tool:web_search" },
    });

    expect(response.status).toBe(500);
    expect(response.headers.get(REQUEST_ID_HEADER)).toBe("req-route1234");
    expect(await response.json()).toEqual({ error: "dependency resolution failed" });

    const [entry] = recentEntries();
    expect(entry?.level).toBe("error");
    expect(entry?.text).toContain("[diag] api.route_failed");
    expect(entry?.text).toContain('"request_id":"req-route1234"');
    expect(entry?.text).toContain('"code":"dependency_resolution_failed"');
    expect(entry?.text).toContain('"status":500');
    expect(entry?.text).toContain('"method":"GET"');
    expect(entry?.text).toContain('"route":"/api/v1/dependencies"');
    expect(entry?.text).toContain('"target":"tool:web_search"');
    expect(entry?.text).toContain("synthetic resolution failure");
  });

  it("preserves a structured body and headers while attaching a generated request ID", async () => {
    const req = new Request("http://localhost/api/v1/pending-actions/action/approve", { method: "POST" });
    const response = routeFailureResponse(req, new Error("apply failed"), {
      message: "Approval outcome may be unknown",
      status: 500,
      body: { ok: false, action: null, error: "Approval outcome may be unknown" },
      headers: { "Cache-Control": "no-store" },
      event: "approval_failed",
      context: { action_id: "action-1" },
    });

    const requestId = response.headers.get(REQUEST_ID_HEADER);
    expect(requestId).toBeTruthy();
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.json()).toEqual({
      ok: false,
      action: null,
      error: "Approval outcome may be unknown",
    });
    const [entry] = recentEntries();
    expect(entry?.text).toContain("[diag] api.approval_failed");
    expect(entry?.text).toContain(`"request_id":"${requestId}"`);
    expect(entry?.text).toContain('"action_id":"action-1"');
  });

  it("logs non-500 failures at warn level", () => {
    const req = new Request("http://localhost/api/v1/example", { method: "POST" });
    const response = routeFailureResponse(req, undefined, { message: "conflict", status: 409 });
    expect(response.status).toBe(409);
    const [entry] = recentEntries();
    expect(entry?.level).toBe("warn");
    expect(entry?.text).toContain('"status":409');
  });
});
