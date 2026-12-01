import { describe, expect, it } from "vitest";
import { NextRequest } from "next/server";
import { GET as gmailCallback } from "./gmail/oauth/callback/route";
import { GET as outlookCallback } from "./outlook/oauth/callback/route";
import { createFlow as createGmailFlow } from "@/lib/integrations/gmail-oauth";
import { createFlow as createOutlookFlow } from "@/lib/integrations/microsoft-oauth";

// oauthHtmlResponse escapes its message; callers must not pre-escape, or
// provider error text renders as `&amp;quot;`.
const flow = { clientId: "cid", clientSecret: "sec", redirectUri: "http://localhost/cb" };
const hostile = 'a"<b>';

describe("oauth callback error pages escape provider text exactly once", () => {
  it("gmail", async () => {
    const { state } = createGmailFlow(flow);
    const res = await gmailCallback(new NextRequest(
      `http://localhost/api/v1/integrations/gmail/oauth/callback?state=${state}&error=${encodeURIComponent(hostile)}`,
    ));
    const html = await res.text();
    expect(html).toContain("a&quot;&lt;b&gt;");
    expect(html).not.toContain("&amp;");
  });

  it("outlook", async () => {
    const { state } = createOutlookFlow(flow);
    const res = await outlookCallback(new NextRequest(
      `http://localhost/api/v1/integrations/outlook/oauth/callback?state=${state}` +
        `&error=${encodeURIComponent(hostile)}&error_description=${encodeURIComponent("x&y")}`,
    ));
    const html = await res.text();
    expect(html).toContain("a&quot;&lt;b&gt;: x&amp;y");
    expect(html).not.toContain("&amp;quot;");
  });
});
