import { describe, it, expect, beforeEach, vi } from "vitest";
import { tool } from "@langchain/core/tools";
import { z } from "zod";
import { registerLangChainPackage } from "./langchain-package";
import {
  registeredNames,
  registeredCategory,
  registeredCapability,
  _resetRegistry,
} from "../runtime/registry";

vi.mock("@/lib/stores/integrations", () => {
  const raw: Record<string, Record<string, string> | undefined> = {};
  return {
    getIntegrationRaw: (name: string) => raw[name] ?? null,
    __setIntegrationRawForTest: (name: string, value: Record<string, string> | undefined) => {
      raw[name] = value;
    },
  };
});

function mkTool(name: string) {
  return tool(async () => "ok", { name, description: name, schema: z.object({}) });
}

describe("registerLangChainPackage", () => {
  beforeEach(() => _resetRegistry());

  it("registers each capability bucket once and maps category/capability", () => {
    registerLangChainPackage({
      category: "Memory",
      tools: {
        read: [mkTool("p_read")],
        write: [mkTool("p_write_1"), mkTool("p_write_2")],
      },
    });

    expect(registeredCategory("p_read")).toBe("Memory");
    expect(registeredCategory("p_write_1")).toBe("Memory");
    expect(registeredCapability("p_read")).toBe("read");
    expect(registeredCapability("p_write_1")).toBe("write");
  });

  it("skips empty buckets without throwing", () => {
    expect(() =>
      registerLangChainPackage({
        category: "Files",
        tools: { read: [mkTool("only_read")] },
      }),
    ).not.toThrow();
    expect(registeredNames().has("only_read")).toBe(true);
  });

  it("unregister handle removes every tool the package registered", () => {
    const handle = registerLangChainPackage({
      category: "Web",
      tools: {
        read: [mkTool("pkg_r")],
        execute: [mkTool("pkg_x")],
      },
    });
    expect(registeredNames().has("pkg_r")).toBe(true);
    expect(registeredNames().has("pkg_x")).toBe(true);

    handle.unregister();
    expect(registeredNames().has("pkg_r")).toBe(false);
    expect(registeredNames().has("pkg_x")).toBe(false);
  });

  it("unregister allows the same names to be re-registered (hot-reload)", () => {
    const a = registerLangChainPackage({
      category: "Web",
      tools: { read: [mkTool("hot")] },
    });
    a.unregister();
    expect(() =>
      registerLangChainPackage({
        category: "Files",
        tools: { read: [mkTool("hot")] },
      }),
    ).not.toThrow();
    expect(registeredCategory("hot")).toBe("Files");
  });

  it("no-auth resolveAuth surfaces a descriptive error", () => {
    const handle = registerLangChainPackage({
      category: "Web",
      tools: { read: [mkTool("noauth")] },
    });
    const result = handle.resolveAuth();
    expect(result).toEqual({ error: expect.stringContaining("no auth bridge") });
  });

  it("with auth bridge, env wins over DB and is forwarded via setAuthResolver", async () => {
    let captured: (() => unknown) | null = null;
    const handle = registerLangChainPackage<{ token: string }>({
      category: "Web",
      tools: { read: [mkTool("withauth")] },
      auth: {
        integrationId: "fake-integration",
        setAuthResolver: (fn) => { captured = fn; },
        resolveAuthFromEnv: () => ({ token: "env-token" }),
        mapStoreFields: () => null,
        notConfiguredError: "not configured",
      },
    });

    expect(captured).toBeTypeOf("function");
    expect(await handle.resolveAuth()).toEqual({ token: "env-token" });
    expect(await (captured as unknown as () => unknown)()).toEqual({ token: "env-token" });
  });

  it("falls back to mapStoreFields when env resolver returns an error and store is non-empty", async () => {
    const integrations = (await import("@/lib/stores/integrations")) as unknown as {
      __setIntegrationRawForTest: (n: string, v: Record<string, string> | undefined) => void;
    };
    integrations.__setIntegrationRawForTest("github", { token: "ghp_from_db" });
    try {
      const handle = registerLangChainPackage<{ token: string }>({
        category: "Web",
        tools: { read: [mkTool("dbfallback")] },
        auth: {
          integrationId: "github",
          setAuthResolver: () => {},
          resolveAuthFromEnv: () => ({ error: "env empty" }),
          mapStoreFields: (raw) => (raw.token ? { token: raw.token } : null),
          notConfiguredError: "should not be returned",
        },
      });
      expect(await handle.resolveAuth()).toEqual({ token: "ghp_from_db" });
    } finally {
      integrations.__setIntegrationRawForTest("github", undefined);
    }
  });

  it("returns notConfiguredError when both env and DB are empty", async () => {
    const handle = registerLangChainPackage<{ token: string }>({
      category: "Web",
      tools: { read: [mkTool("unconfigured")] },
      auth: {
        integrationId: "github",
        setAuthResolver: () => {},
        resolveAuthFromEnv: () => ({ error: "env empty" }),
        mapStoreFields: () => null,
        notConfiguredError: "must configure github",
      },
    });
    expect(await handle.resolveAuth()).toEqual({ error: "must configure github" });
  });

  it("runs resolveStoreAuth when the sync store mapping has no match (OAuth fallback)", async () => {
    const integrations = (await import("@/lib/stores/integrations")) as unknown as {
      __setIntegrationRawForTest: (n: string, v: Record<string, string> | undefined) => void;
    };
    integrations.__setIntegrationRawForTest("atlassian", {
      client_id: "cid",
      client_secret: "sec",
      refresh_token: "rt",
      cloud_id: "cloud-1",
    });
    try {
      const handle = registerLangChainPackage<{ accessToken?: string; cloudId?: string }>({
        category: "Atlassian",
        tools: { read: [mkTool("oauthfallback")] },
        auth: {
          integrationId: "atlassian",
          setAuthResolver: () => {},
          resolveAuthFromEnv: () => ({ error: "env empty" }),
          mapStoreFields: () => null,
          resolveStoreAuth: async (raw) =>
            raw.refresh_token ? { accessToken: "tok-1", cloudId: raw.cloud_id } : null,
          notConfiguredError: "should not be returned",
        },
      });
      expect(await handle.resolveAuth()).toEqual({ accessToken: "tok-1", cloudId: "cloud-1" });
    } finally {
      integrations.__setIntegrationRawForTest("atlassian", undefined);
    }
  });

  describe("registered resolver stays synchronous when it can (sync-only packages)", () => {
    // github-langchain and jira-align-langchain call the resolver without
    // `await`; a Promise there becomes `Bearer undefined` (issue #1139).
    type Creds = { token: string };
    type Integrations = {
      __setIntegrationRawForTest: (n: string, v: Record<string, string> | undefined) => void;
    };
    const register = (
      name: string,
      auth: {
        env?: () => Creds | { error: string };
        map?: (raw: Record<string, string>) => Creds | null;
        store?: (raw: Record<string, string>) => Promise<Creds | { error: string } | null>;
      },
    ) => {
      let captured: (() => unknown) | null = null;
      registerLangChainPackage<Creds>({
        category: "Web",
        tools: { read: [mkTool(name)] },
        auth: {
          integrationId: "github",
          setAuthResolver: (fn) => { captured = fn; },
          resolveAuthFromEnv: auth.env ?? (() => ({ error: "env empty" })),
          mapStoreFields: auth.map ?? ((raw) => (raw.token ? { token: raw.token } : null)),
          ...(auth.store ? { resolveStoreAuth: auth.store } : {}),
          notConfiguredError: "must configure github",
        },
      });
      return captured as unknown as () => unknown;
    };

    it("returns the env credential directly, not a Promise", () => {
      const resolver = register("syncenv", { env: () => ({ token: "env-token" }) });
      expect(resolver()).toEqual({ token: "env-token" });
    });

    it("returns a mapped saved credential directly, not a Promise", async () => {
      const integrations = (await import("@/lib/stores/integrations")) as unknown as Integrations;
      integrations.__setIntegrationRawForTest("github", { token: "ghp_saved" });
      try {
        const resolver = register("syncsaved", {});
        const result = resolver();
        expect(result).not.toBeInstanceOf(Promise);
        expect(result).toEqual({ token: "ghp_saved" });
      } finally {
        integrations.__setIntegrationRawForTest("github", undefined);
      }
    });

    it("returns the not-configured error directly when nothing is saved", () => {
      const resolver = register("syncnone", {});
      const result = resolver();
      expect(result).not.toBeInstanceOf(Promise);
      expect(result).toEqual({ error: "must configure github" });
    });

    it("does not call resolveStoreAuth when the sync mapping already matched", async () => {
      const integrations = (await import("@/lib/stores/integrations")) as unknown as Integrations;
      integrations.__setIntegrationRawForTest("github", { token: "ghp_saved" });
      const store = vi.fn(async () => ({ token: "oauth" }));
      try {
        const resolver = register("syncskipstore", { store });
        expect(resolver()).toEqual({ token: "ghp_saved" });
        expect(store).not.toHaveBeenCalled();
      } finally {
        integrations.__setIntegrationRawForTest("github", undefined);
      }
    });

    it("still resolves async store auth, and falls back to not-configured on null", async () => {
      const integrations = (await import("@/lib/stores/integrations")) as unknown as Integrations;
      integrations.__setIntegrationRawForTest("github", { refresh_token: "rt" });
      try {
        const oauth = register("asyncstore", { store: async () => ({ token: "oauth-token" }) });
        expect(await oauth()).toEqual({ token: "oauth-token" });

        const none = register("asyncnull", { store: async () => null });
        expect(await none()).toEqual({ error: "must configure github" });
      } finally {
        integrations.__setIntegrationRawForTest("github", undefined);
      }
    });
  });

  it("propagates a resolveStoreAuth error instead of the not-configured message", async () => {
    const integrations = (await import("@/lib/stores/integrations")) as unknown as {
      __setIntegrationRawForTest: (n: string, v: Record<string, string> | undefined) => void;
    };
    integrations.__setIntegrationRawForTest("atlassian", { refresh_token: "rt" });
    try {
      const handle = registerLangChainPackage<{ token?: string }>({
        category: "Atlassian",
        tools: { read: [mkTool("oautherror")] },
        auth: {
          integrationId: "atlassian",
          setAuthResolver: () => {},
          resolveAuthFromEnv: () => ({ error: "env empty" }),
          mapStoreFields: () => null,
          resolveStoreAuth: async () => ({ error: "Atlassian OAuth refresh failed: revoked" }),
          notConfiguredError: "must configure atlassian",
        },
      });
      expect(await handle.resolveAuth()).toEqual({ error: "Atlassian OAuth refresh failed: revoked" });
    } finally {
      integrations.__setIntegrationRawForTest("atlassian", undefined);
    }
  });
});
