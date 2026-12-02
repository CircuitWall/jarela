import { describe, expect, it } from "vitest";
import {
  chainShapeIsAccepted,
  evaluateAudit,
  isOptionalBuildFallback,
  parseAuditJson,
} from "./audit-production.mjs";

// Shapes copied from `npm audit --omit=dev --json` and package-lock.json on
// 2026-12-02, when the tar advisories had no in-range fix for node-gyp.
function tarChainAudit() {
  return {
    vulnerabilities: {
      tar: {
        name: "tar",
        severity: "high",
        range: "<=8.0.1",
        via: [{
          source: 1251100,
          name: "tar",
          dependency: "tar",
          title: "node-tar: test advisory",
          url: "https://github.com/advisories/GHSA-test",
          severity: "high",
          range: ">=7.5.5 <8.0.0",
        }],
        effects: ["node-gyp"],
        nodes: ["node_modules/node-gyp/node_modules/tar"],
      },
      "node-gyp": {
        name: "node-gyp",
        severity: "high",
        range: "*",
        via: ["tar"],
        effects: ["@appthreat/sqlite3"],
        nodes: ["node_modules/node-gyp"],
      },
      "@appthreat/sqlite3": {
        name: "@appthreat/sqlite3",
        severity: "high",
        range: "*",
        via: ["node-gyp"],
        effects: [],
        nodes: ["node_modules/@appthreat/sqlite3"],
      },
    },
  };
}

function lockFixture({ gypOptional = true, tarOptional = true } = {}) {
  return {
    packages: {
      "node_modules/@appthreat/sqlite3": {
        version: "9.1.0",
        optionalDependencies: { "node-gyp": "13.x" },
        peerDependencies: { "node-gyp": "13.x" },
      },
      "node_modules/node-gyp": {
        version: "13.1.0",
        ...(gypOptional ? { optional: true } : {}),
      },
      "node_modules/node-gyp/node_modules/tar": {
        version: "7.5.21",
        ...(tarOptional ? { optional: true } : {}),
      },
    },
  };
}

describe("audit-production exception", () => {
  it("accepts the reviewed optional sqlite3 -> node-gyp -> tar chain", () => {
    const result = evaluateAudit(tarChainAudit(), lockFixture());
    expect(result.ok).toBe(true);
    expect(result.accepted.map((entry) => entry.name).sort())
      .toEqual(["@appthreat/sqlite3", "node-gyp", "tar"]);
    expect(result.unexpected).toEqual([]);
  });

  it("fails on any unrelated high or critical advisory", () => {
    const audit = tarChainAudit();
    audit.vulnerabilities.minimatch = {
      name: "minimatch",
      severity: "high",
      range: "7.4.0 - 11.0.7",
      via: [{ name: "minimatch", title: "minimatch: test advisory", url: "https://example.test", severity: "high", range: "7.4.0 - 11.0.7" }],
      effects: [],
      nodes: ["node_modules/minimatch"],
    };
    const result = evaluateAudit(audit, lockFixture());
    expect(result.ok).toBe(false);
    expect(result.unexpected.map((entry) => entry.name)).toContain("minimatch");
  });

  it("fails when tar gains another dependent", () => {
    const audit = tarChainAudit();
    audit.vulnerabilities.tar.effects = ["node-gyp", "some-other-package"];
    expect(chainShapeIsAccepted(audit.vulnerabilities)).toBe(false);
    expect(evaluateAudit(audit, lockFixture()).ok).toBe(false);
  });

  it("fails when the chain stops being an optional build fallback", () => {
    expect(isOptionalBuildFallback(lockFixture({ gypOptional: false }))).toBe(false);
    expect(isOptionalBuildFallback(lockFixture({ tarOptional: false }))).toBe(false);
    expect(evaluateAudit(tarChainAudit(), lockFixture({ tarOptional: false })).ok).toBe(false);
  });

  it("fails when a dependency edge leaves the reviewed chain", () => {
    const audit = tarChainAudit();
    audit.vulnerabilities["node-gyp"].via = ["some-other-package"];
    expect(chainShapeIsAccepted(audit.vulnerabilities)).toBe(false);
  });

  it("ignores moderate advisories, matching --audit-level=high", () => {
    const audit = tarChainAudit();
    audit.vulnerabilities.glob = {
      name: "glob",
      severity: "moderate",
      range: "13.0.5 - 14.0.5",
      via: [{ name: "glob", title: "glob: test advisory", url: "https://example.test", severity: "moderate", range: "13.0.5 - 14.0.5" }],
      effects: [],
      nodes: ["node_modules/glob"],
    };
    const result = evaluateAudit(audit, lockFixture());
    expect(result.ok).toBe(true);
    expect(result.accepted.map((entry) => entry.name).sort())
      .toEqual(["@appthreat/sqlite3", "node-gyp", "tar"]);
  });

  it("returns no findings for a clean report", () => {
    const result = evaluateAudit({ vulnerabilities: {} }, lockFixture());
    expect(result).toEqual({ ok: true, accepted: [], unexpected: [] });
  });

  it("parses audit JSON after npm warning output", () => {
    const report = parseAuditJson('npm warn something\n{"vulnerabilities":{}}\n');
    expect(report).toEqual({ vulnerabilities: {} });
  });
});
