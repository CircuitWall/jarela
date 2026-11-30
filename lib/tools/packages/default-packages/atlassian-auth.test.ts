import { describe, it, expect, vi, beforeEach } from "vitest";

const getAtlassianAccessToken = vi.fn();

vi.mock("@/lib/integrations/atlassian-oauth", () => ({
  getAtlassianAccessToken: (...args: unknown[]) => getAtlassianAccessToken(...args),
}));

const { resolveAtlassianOAuthStoreAuth } = await import("./atlassian");

describe("atlassian package OAuth store auth", () => {
  beforeEach(() => {
    getAtlassianAccessToken.mockReset();
  });

  it("returns null when the store row has no OAuth refresh token", async () => {
    expect(await resolveAtlassianOAuthStoreAuth({ url: "https://x.atlassian.net", email: "a@b", api_token: "pat" })).toBeNull();
    expect(getAtlassianAccessToken).not.toHaveBeenCalled();
  });

  it("refreshes the token and maps the OAuth auth shape", async () => {
    getAtlassianAccessToken.mockResolvedValue("tok-1");
    expect(await resolveAtlassianOAuthStoreAuth({
      client_id: "cid",
      client_secret: "sec",
      refresh_token: "rt",
      cloud_id: "cloud-1",
      url: "https://x.atlassian.net/",
    })).toEqual({
      url: "https://x.atlassian.net",
      accessToken: "tok-1",
      cloudId: "cloud-1",
    });
    expect(getAtlassianAccessToken).toHaveBeenCalledWith({
      client_id: "cid",
      client_secret: "sec",
      refresh_token: "rt",
      cloud_id: "cloud-1",
    });
  });

  it("omits url/cloudId when the row does not have them", async () => {
    getAtlassianAccessToken.mockResolvedValue("tok-1");
    expect(await resolveAtlassianOAuthStoreAuth({
      client_id: "cid",
      client_secret: "sec",
      refresh_token: "rt",
    })).toEqual({ accessToken: "tok-1" });
  });

  it("propagates the refresh error shape", async () => {
    getAtlassianAccessToken.mockResolvedValue({ error: "Atlassian OAuth refresh failed: revoked" });
    expect(await resolveAtlassianOAuthStoreAuth({
      client_id: "cid",
      client_secret: "sec",
      refresh_token: "rt",
    })).toEqual({ error: "Atlassian OAuth refresh failed: revoked" });
  });
});
