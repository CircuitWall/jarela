import { describe, it, expect, vi, afterEach } from "vitest";
import {
  setAuthResolver,
  resolveAuth,
  authHeader,
  atlassianFetch,
  type AtlassianAuth,
} from "../src/index";

// OAuth (3-legged) auth support: the resolver may hand back an accessToken
// instead of email + apiToken, and may be async. Sites without a stored
// site URL fall back to the api.atlassian.com gateway via cloudId.

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("authHeader", () => {
  it("emits a Bearer header when accessToken is present", () => {
    expect(authHeader({ url: "https://x.atlassian.net", accessToken: "tok-1" })).toBe("Bearer tok-1");
  });

  it("emits a Basic header for email + apiToken credentials", () => {
    expect(authHeader({ url: "https://x.atlassian.net", email: "a@b", apiToken: "pat" })).toBe(
      "Basic " + Buffer.from("a@b:pat").toString("base64"),
    );
  });
});

describe("resolveAuth", () => {
  it("awaits an async resolver", async () => {
    setAuthResolver(async () => ({
      url: "https://x.atlassian.net",
      accessToken: "tok-1",
    }));
    const auth = await resolveAuth();
    expect(auth).toEqual({ url: "https://x.atlassian.net", accessToken: "tok-1" });
  });

  it("rejects auth with neither accessToken nor email + apiToken", async () => {
    setAuthResolver(() => ({ url: "https://x.atlassian.net" }) as AtlassianAuth);
    const auth = await resolveAuth();
    expect("error" in auth).toBe(true);
  });

  it("propagates resolver errors", async () => {
    setAuthResolver(async () => ({ error: "not connected" }));
    const auth = await resolveAuth();
    expect(auth).toEqual({ error: "not connected" });
  });
});

describe("atlassianFetch with OAuth", () => {
  it("sends the Bearer token and routes rest paths through the jira gateway when only a cloudId is known", async () => {
    setAuthResolver(async () => ({ accessToken: "tok-1", cloudId: "cid-1" }));
    const fetchMock = vi.fn(async () =>
      new Response(JSON.stringify({ ok: true }), { status: 200 }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const data = await atlassianFetch({ accessToken: "tok-1", cloudId: "cid-1" } as AtlassianAuth, "/rest/api/3/myself");
    expect(data).toEqual({ ok: true });

    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("https://api.atlassian.com/ex/jira/cid-1/rest/api/3/myself");
    expect(new Headers(init.headers).get("Authorization")).toBe("Bearer tok-1");
  });

  it("routes wiki paths through the confluence gateway when only a cloudId is known", async () => {
    setAuthResolver(async () => ({ accessToken: "tok-1", cloudId: "cid-1" }));
    const fetchMock = vi.fn(async () => new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);

    await atlassianFetch({ accessToken: "tok-1", cloudId: "cid-1" } as AtlassianAuth, "/wiki/api/v2/spaces");
    const [url] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("https://api.atlassian.com/ex/confluence/cid-1/wiki/api/v2/spaces");
  });

  it("errors when there is no site URL and no cloudId", async () => {
    setAuthResolver(async () => ({ accessToken: "tok-1" }));
    const data = await atlassianFetch({ accessToken: "tok-1" } as AtlassianAuth, "/rest/api/3/myself");
    expect("error" in (data as { error?: string })).toBe(true);
  });
});
