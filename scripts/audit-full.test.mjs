import { describe, expect, it } from "vitest";
import {
  ALLOWED_ADVISORIES,
  advisoryKeys,
  evaluateFullAudit,
} from "./audit-full.mjs";

// Shape copied from the failed v3.15.0 release gate (`npm audit --json`): the
// advisory sits on `tar`; node-gyp and @appthreat/sqlite3 only point at it.
function tarReport(severity = "high") {
  return {
    vulnerabilities: {
      tar: {
        name: "tar",
        severity,
        via: [{
          source: 1251101,
          name: "tar",
          title: "node-tar: Denial of service via unbounded memory allocation",
          url: "https://github.com/advisories/GHSA-9239-v992-p74f",
          severity,
          range: "<8.0.0",
        }],
        effects: ["node-gyp"],
      },
      "node-gyp": { name: "node-gyp", severity, via: ["tar"], effects: ["@appthreat/sqlite3"] },
      "@appthreat/sqlite3": { name: "@appthreat/sqlite3", severity, via: ["node-gyp"], effects: [] },
    },
  };
}

describe("full dependency graph audit", () => {
  it("passes a clean report", () => {
    expect(evaluateFullAudit({ vulnerabilities: {} }, [])).toEqual({ ok: true, unexpected: [] });
  });

  it("fails on an advisory that is not allowlisted, naming it", () => {
    const result = evaluateFullAudit(tarReport(), []);
    expect(result.ok).toBe(false);
    expect(result.unexpected).toEqual([
      expect.objectContaining({
        id: "GHSA-9239-v992-p74f",
        packageName: "tar",
        severity: "high",
        title: expect.stringContaining("unbounded memory allocation"),
      }),
    ]);
  });

  it("accepts the same advisory once it is allowlisted by id", () => {
    const allowed = [{ id: "GHSA-9239-v992-p74f", reason: "test", reviewed: "2026-12-09" }];
    expect(evaluateFullAudit(tarReport(), allowed)).toEqual({ ok: true, unexpected: [] });
  });

  it("allowlisting one advisory does not hide another", () => {
    const report = tarReport();
    report.vulnerabilities.tar.via.push({
      source: 1,
      name: "tar",
      title: "second advisory",
      url: "https://github.com/advisories/GHSA-aaaa-bbbb-cccc",
      severity: "moderate",
    });
    const allowed = [{ id: "GHSA-9239-v992-p74f", reason: "test", reviewed: "2026-12-09" }];
    const result = evaluateFullAudit(report, allowed);
    expect(result.ok).toBe(false);
    expect(result.unexpected.map((entry) => entry.id)).toEqual(["GHSA-aaaa-bbbb-cccc"]);
  });

  it("gates moderate, high, and critical but ignores low and info", () => {
    expect(evaluateFullAudit(tarReport("moderate"), []).ok).toBe(false);
    expect(evaluateFullAudit(tarReport("critical"), []).ok).toBe(false);
    expect(evaluateFullAudit(tarReport("low"), []).ok).toBe(true);
  });

  it("ignores package-name via entries; only advisory objects count", () => {
    const report = { vulnerabilities: { a: { name: "a", severity: "high", via: ["b"], effects: [] } } };
    expect(evaluateFullAudit(report, []).ok).toBe(true);
  });

  it("fails closed when an advisory has no GHSA url", () => {
    const report = tarReport();
    delete report.vulnerabilities.tar.via[0].url;
    const result = evaluateFullAudit(report, [{ id: "GHSA-9239-v992-p74f", reason: "r", reviewed: "2026-12-09" }]);
    expect(result.ok).toBe(false);
    expect(result.unexpected[0].id).toBeNull();
  });

  it("lists each advisory once even when several packages report it", () => {
    const report = tarReport();
    report.vulnerabilities["node-gyp"].via.push(report.vulnerabilities.tar.via[0]);
    expect(advisoryKeys(report)).toEqual(["GHSA-9239-v992-p74f"]);
  });

  it("surfaces an npm audit error instead of passing", () => {
    expect(() => evaluateFullAudit({ error: { code: "E500", summary: "boom" } }, [])).toThrow(/boom/);
  });
});

describe("allowlist hygiene", () => {
  it("requires an id, reason, and review date on every entry", () => {
    for (const entry of ALLOWED_ADVISORIES) {
      expect(entry.id).toMatch(/^GHSA-[a-z0-9]{4}-[a-z0-9]{4}-[a-z0-9]{4}$/);
      expect(entry.reason?.length ?? 0).toBeGreaterThan(10);
      expect(entry.reviewed).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    }
    expect(new Set(ALLOWED_ADVISORIES.map((entry) => entry.id)).size).toBe(ALLOWED_ADVISORIES.length);
  });

  it("starts empty: the node-tar chain is fixed upstream, not accepted", () => {
    expect(ALLOWED_ADVISORIES).toEqual([]);
  });
});
