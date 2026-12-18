import { describe, expect, it } from "vitest";
import { apiErrorFromResponse, JarelaApiError } from "./api-error";
import { REQUEST_ID_HEADER } from "./error-presentation";

function jsonResponse(body: unknown, status: number, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...headers },
  });
}

describe("JarelaApiError", () => {
  it("parses structured JSON errors without exposing the raw envelope in the message", async () => {
    const error = await apiErrorFromResponse(jsonResponse(
      { error: "Provider unavailable", code: "provider_unavailable", detail: "upstream timeout" },
      503,
      { [REQUEST_ID_HEADER]: "req-12345678" },
    ));
    expect(error).toBeInstanceOf(JarelaApiError);
    expect(error.name).toBe("JarelaApiError");
    expect(error.status).toBe(503);
    expect(error.message).toBe("503 Provider unavailable");
    expect(error.serverMessage).toBe("Provider unavailable");
    expect(error.code).toBe("provider_unavailable");
    expect(error.detail).toBe("upstream timeout");
    expect(error.requestId).toBe("req-12345678");
    expect(error.retryable).toBe(true);
  });

  it("falls back to text or status text and ignores HTML bodies", async () => {
    const plain = await apiErrorFromResponse(new Response("plain failure", { status: 400 }));
    expect(plain.message).toBe("400 plain failure");
    expect(plain.code).toBe("http_400");
    expect(plain.retryable).toBe(false);

    const html = await apiErrorFromResponse(new Response("<html>bad gateway</html>", {
      status: 502,
      headers: { "Content-Type": "text/html" },
    }));
    expect(html.serverMessage).toBe("Request failed");
    expect(html.retryable).toBe(true);
  });

  it("accepts body request_id and explicit retryable only when valid", async () => {
    const bodyId = await apiErrorFromResponse(jsonResponse(
      { error: "Conflict", code: "run_in_flight", request_id: "req-body1234", retryable: false },
      409,
    ));
    expect(bodyId.requestId).toBe("req-body1234");
    expect(bodyId.retryable).toBe(false);
    expect(bodyId.code).toBe("run_in_flight");

    const invalid = await apiErrorFromResponse(jsonResponse(
      { error: "Bad", request_id: "has spaces" },
      400,
      { [REQUEST_ID_HEADER]: "bad header" },
    ));
    expect(invalid.requestId).toBeNull();
  });
});
