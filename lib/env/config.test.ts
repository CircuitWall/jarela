import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Stub the data-dir resolver so the test doesn't touch the real filesystem.
vi.mock("@/lib/db/data-dir", () => ({
  getDataDir: () => "/tmp/jarela-test-data",
}));

import { getConfig, resetConfigCache } from "./config";
import { USAGE_STRATEGIES } from "@/lib/agents/usage-strategy";

const KEYS = [
  "JARELA_PORT",
  "PORT",
  "JARELA_HOSTNAME",
  "HOSTNAME",
  "JARELA_RECURSION_LIMIT",
  "JARELA_VOICE_TIMEOUT_MS",
  "JARELA_IMAGE_TIMEOUT_MS",
  "JARELA_IMAGE_PROVIDER",
  "JARELA_IMAGE_MODEL",
  "JARELA_PROVIDER_TOOL_LIMIT",
  "JARELA_PROVIDER_RATE_LIMITS",
  "JARELA_FETCH_TOOL_MAX_BYTES",
  "JARELA_EXEC_MAX_OUTPUT_BYTES",
  "JARELA_TOOL_RESULT_MAX_BYTES",
  "JARELA_FILES_MAX_READ_BYTES",
  "JARELA_FILES_MAX_WRITE_BYTES",
  "JARELA_DOC_MAX_FILE_BYTES",
  "JARELA_DOC_MAX_FILES_PER_SOURCE",
  "JARELA_MODEL_ROUTER_MODE",
  "JARELA_MODEL_ROUTER_POLICY",
  "JARELA_USAGE_STRATEGY",
  "JARELA_SCREEN_UNLOCK_MAX_DEVICES",
  "JARELA_SCREEN_UNLOCK_DEVICE_TTL_DAYS",
  "NEXT_PUBLIC_APP_NAME",
  "NEXT_PUBLIC_APP_DESCRIPTION",
  "NEXT_PUBLIC_APP_ISSUE_URL",
] as const;

describe("getConfig", () => {
  const saved: Record<string, string | undefined> = {};

  beforeEach(() => {
    for (const k of KEYS) {
      saved[k] = process.env[k];
      delete process.env[k];
    }
    resetConfigCache();
  });

  afterEach(() => {
    for (const k of KEYS) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
    resetConfigCache();
  });

  it("returns defaults when nothing is set", () => {
    const c = getConfig();
    expect(c.port).toBe(4312);
    expect(c.hostname).toBe("127.0.0.1");
    expect(c.recursionLimit).toBe(200);
    expect(c.voiceTimeoutMs).toBe(60_000);
    expect(c.imageTimeoutMs).toBe(60_000);
    expect(c.imageProvider).toBe("google");
    expect(c.imageModel).toBe("");
    expect(c.providerToolLimit).toBe(512);
    expect(c.fetchToolMaxBytes).toBe(8_000_000);
    expect(c.execMaxOutputBytes).toBe(64_000);
    expect(c.toolResultMaxBytes).toBe(16 * 1024);
    expect(c.filesMaxReadBytes).toBe(1_000_000);
    expect(c.filesMaxWriteBytes).toBe(16_000_000);
    expect(c.docMaxFileBytes).toBe(10 * 1024 * 1024);
    expect(c.docMaxFilesPerSource).toBe(20_000);
    expect(c.providerRateLimits).toBe("");
    expect(c.modelRouterMode).toBe("off");
    expect(c.modelRouterPolicy).toBe("balanced");
    expect(c.usageStrategy).toBe("balanced");
    expect(c.dataDir).toBe("/tmp/jarela-test-data");
    expect(c.appName).toBe("Jarela");
    expect(c.appDescription).toBe("Jarela — local chat interface for LangGraph agents");
    expect(c.issueUrl).toBe("https://github.com/CircuitWall/jarela/issues/new");
  });

  it("honours NEXT_PUBLIC_APP_NAME override", () => {
    process.env.NEXT_PUBLIC_APP_NAME = "MyFork";
    resetConfigCache();
    expect(getConfig().appName).toBe("MyFork");
  });

  it("honours NEXT_PUBLIC_APP_DESCRIPTION override", () => {
    process.env.NEXT_PUBLIC_APP_DESCRIPTION = "MyFork — internal fork";
    resetConfigCache();
    expect(getConfig().appDescription).toBe("MyFork — internal fork");
  });

  it("honours NEXT_PUBLIC_APP_ISSUE_URL override", () => {
    process.env.NEXT_PUBLIC_APP_ISSUE_URL = "https://example.com/issues/new";
    resetConfigCache();
    expect(getConfig().issueUrl).toBe("https://example.com/issues/new");
  });

  it("parses the image provider and model setting", () => {
    process.env.JARELA_IMAGE_PROVIDER = "openrouter";
    process.env.JARELA_IMAGE_MODEL = " openai/gpt-image-1 ";
    resetConfigCache();
    const c = getConfig();
    expect(c.imageProvider).toBe("openrouter");
    expect(c.imageModel).toBe("openai/gpt-image-1");

    process.env.JARELA_IMAGE_PROVIDER = "stability";
    resetConfigCache();
    expect(getConfig().imageProvider).toBe("google");
  });

  it("honours configured tool and document limits", () => {
    process.env.JARELA_FETCH_TOOL_MAX_BYTES = "9000000";
    process.env.JARELA_EXEC_MAX_OUTPUT_BYTES = "96000";
    process.env.JARELA_FILES_MAX_READ_BYTES = "2000000";
    process.env.JARELA_FILES_MAX_WRITE_BYTES = "32000000";
    process.env.JARELA_DOC_MAX_FILE_BYTES = "12000000";
    process.env.JARELA_DOC_MAX_FILES_PER_SOURCE = "25000";
    resetConfigCache();

    const c = getConfig();
    expect(c.fetchToolMaxBytes).toBe(9_000_000);
    expect(c.execMaxOutputBytes).toBe(96_000);
    expect(c.filesMaxReadBytes).toBe(2_000_000);
    expect(c.filesMaxWriteBytes).toBe(32_000_000);
    expect(c.docMaxFileBytes).toBe(12_000_000);
    expect(c.docMaxFilesPerSource).toBe(25_000);
  });

  it("refreshes the shared tool-result limit after configuration invalidation", () => {
    expect(getConfig().toolResultMaxBytes).toBe(16 * 1024);
    process.env.JARELA_TOOL_RESULT_MAX_BYTES = "32768";
    expect(getConfig().toolResultMaxBytes).toBe(16 * 1024);
    resetConfigCache();
    expect(getConfig().toolResultMaxBytes).toBe(32768);
  });

  it("preserves legacy tool-result limit parsing", () => {
    for (const value of ["", "0", "-5", "abc", "Infinity"]) {
      process.env.JARELA_TOOL_RESULT_MAX_BYTES = value;
      resetConfigCache();
      expect(getConfig().toolResultMaxBytes).toBe(16 * 1024);
    }
    process.env.JARELA_TOOL_RESULT_MAX_BYTES = "100.9";
    resetConfigCache();
    expect(getConfig().toolResultMaxBytes).toBe(100);
  });

  it("prefers JARELA_PORT over PORT", () => {
    process.env.PORT = "5000";
    process.env.JARELA_PORT = "6000";
    resetConfigCache();
    expect(getConfig().port).toBe(6000);
  });

  it("falls back to PORT when JARELA_PORT is unset", () => {
    process.env.PORT = "5000";
    resetConfigCache();
    expect(getConfig().port).toBe(5000);
  });

  it("rejects invalid ports and falls back to the default", () => {
    process.env.JARELA_PORT = "not-a-number";
    resetConfigCache();
    expect(getConfig().port).toBe(4312);

    process.env.JARELA_PORT = "99999";
    resetConfigCache();
    expect(getConfig().port).toBe(4312);
  });

  it("honours JARELA_HOSTNAME and JARELA_RECURSION_LIMIT", () => {
    process.env.JARELA_HOSTNAME = "0.0.0.0";
    process.env.JARELA_RECURSION_LIMIT = "50";
    resetConfigCache();
    const c = getConfig();
    expect(c.hostname).toBe("0.0.0.0");
    expect(c.recursionLimit).toBe(50);
  });

  it("memoises results across calls", () => {
    const a = getConfig();
    const b = getConfig();
    expect(a).toBe(b);
  });

  it("invalidates every route-bundle snapshot when one module resets config", async () => {
    expect(getConfig().providerToolLimit).toBe(512);
    vi.resetModules();
    const other = await import("./config");
    process.env.JARELA_PROVIDER_TOOL_LIMIT = "64";
    other.resetConfigCache();
    expect(getConfig().providerToolLimit).toBe(64);
    expect(other.getConfig()).toBe(getConfig());
  });

  it("parses model router settings", () => {
    process.env.JARELA_MODEL_ROUTER_MODE = "heuristic";
    process.env.JARELA_MODEL_ROUTER_POLICY = "cheap";
    resetConfigCache();
    const c = getConfig();
    expect(c.modelRouterMode).toBe("heuristic");
    expect(c.modelRouterPolicy).toBe("cheap");
  });

  it("parses valid usage strategies and falls back for invalid values", () => {
    for (const strategy of USAGE_STRATEGIES) {
      process.env.JARELA_USAGE_STRATEGY = `  ${strategy.toUpperCase()}  `;
      resetConfigCache();
      expect(getConfig().usageStrategy).toBe(strategy);
    }

    process.env.JARELA_USAGE_STRATEGY = "unknown";
    resetConfigCache();
    expect(getConfig().usageStrategy).toBe("balanced");
  });

  it("honours JARELA_PROVIDER_TOOL_LIMIT", () => {
    process.env.JARELA_PROVIDER_TOOL_LIMIT = "768";
    resetConfigCache();
    expect(getConfig().providerToolLimit).toBe(768);
  });

  it("honours JARELA_PROVIDER_RATE_LIMITS", () => {
    process.env.JARELA_PROVIDER_RATE_LIMITS = ' {"gemini":{"requestsPerMinute":10}} ';
    resetConfigCache();
    expect(getConfig().providerRateLimits).toBe('{"gemini":{"requestsPerMinute":10}}');
  });

  // ADR-0155: how many phones may be enrolled for Face ID unlock of the idle screen lock.
  describe("JARELA_SCREEN_UNLOCK_MAX_DEVICES", () => {
    it("defaults to 5", () => {
      expect(getConfig().screenUnlockMaxDevices).toBe(5);
    });

    it("honours an override", () => {
      process.env.JARELA_SCREEN_UNLOCK_MAX_DEVICES = "2";
      resetConfigCache();
      expect(getConfig().screenUnlockMaxDevices).toBe(2);
    });

    it("falls back to the default for values that are not a positive number", () => {
      for (const bad of ["0", "-3", "many", "NaN", ""]) {
        process.env.JARELA_SCREEN_UNLOCK_MAX_DEVICES = bad;
        resetConfigCache();
        expect(getConfig().screenUnlockMaxDevices, bad).toBe(5);
      }
    });

    it("never rounds down to zero, which would refuse every enrolment", () => {
      process.env.JARELA_SCREEN_UNLOCK_MAX_DEVICES = "0.5";
      resetConfigCache();
      expect(getConfig().screenUnlockMaxDevices).toBe(1);
    });
  });

  // ADR-0155: an enrolled phone that has not been used for this many days is removed (server-side lifecycle).
  describe("JARELA_SCREEN_UNLOCK_DEVICE_TTL_DAYS", () => {
    it("defaults to 90", () => {
      expect(getConfig().screenUnlockDeviceTtlDays).toBe(90);
    });

    it("honours an override", () => {
      process.env.JARELA_SCREEN_UNLOCK_DEVICE_TTL_DAYS = "30";
      resetConfigCache();
      expect(getConfig().screenUnlockDeviceTtlDays).toBe(30);
    });

    it("falls back to the default for values that are not a positive number", () => {
      for (const bad of ["0", "-1", "forever", "NaN", ""]) {
        process.env.JARELA_SCREEN_UNLOCK_DEVICE_TTL_DAYS = bad;
        resetConfigCache();
        expect(getConfig().screenUnlockDeviceTtlDays, bad).toBe(90);
      }
    });

    it("never rounds down to zero, which would expire every device at once", () => {
      process.env.JARELA_SCREEN_UNLOCK_DEVICE_TTL_DAYS = "0.4";
      resetConfigCache();
      expect(getConfig().screenUnlockDeviceTtlDays).toBe(1);
    });
  });
});
