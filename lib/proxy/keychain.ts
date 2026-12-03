// macOS keychain → PEM bundle export (ADR-0020). A TLS-intercepting
// corporate proxy's root lands in the System/Login keychains via MDM or
// manual install. We export those certs to one PEM file under the data dir
// and point undici's `requestTls.ca` (live) and the launchd plist's
// `NODE_EXTRA_CA_CERTS` (next restart) at it — no manual paste.

import { execFileSync } from "node:child_process";
import { existsSync, writeFileSync, chmodSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { getDataDir } from "@/lib/db/data-dir";

export interface KeychainExtractResult {
  pemPath: string;        // absolute path to the written bundle
  certCount: number;      // unique BEGIN CERTIFICATE blocks
  source: "macos-keychain";
  keychains: string[];    // which keychains contributed
}

const KEYCHAINS_TO_TRY = [
  "/Library/Keychains/System.keychain",
  "/System/Library/Keychains/SystemRootCertificates.keychain",
  // login.keychain-db lives under each user's home; resolved at runtime.
];

const PEM_BLOCK_RE = /-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g;

// Deduped PEM blocks in first-seen order (pure parser; no fs / spawn).
export function parseSecurityFindCertificate(stdout: string): string[] {
  const seen = new Set<string>();
  const blocks: string[] = [];
  const matches = stdout.match(PEM_BLOCK_RE) ?? [];
  for (const raw of matches) {
    // Normalise line endings so a CR-different copy of the same cert
    // doesn't slip past the dedupe.
    const normalised = raw.replace(/\r\n/g, "\n").trim();
    if (seen.has(normalised)) continue;
    seen.add(normalised);
    blocks.push(normalised);
  }
  return blocks;
}

// Write all macOS trust-store certificates to <dataDir>/system-ca.pem.
// Returns { error } off darwin: proceed without an injected bundle.
export function extractSystemKeychainCAs(): KeychainExtractResult | { error: string } {
  if (process.platform !== "darwin") {
    return { error: "system trust extraction is macOS-only in v1" };
  }

  const candidates = [...KEYCHAINS_TO_TRY, join(homedir(), "Library/Keychains/login.keychain-db")];
  const used: string[] = [];
  const allPem: string[] = [];

  for (const kc of candidates) {
    if (!existsSync(kc)) continue;
    try {
      // -a = all matches, -p = PEM, restricted to this keychain. Fixed argv, no shell.
      const out = execFileSync(
        "/usr/bin/security",
        ["find-certificate", "-a", "-p", kc],
        { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 },
      );
      const blocks = parseSecurityFindCertificate(out);
      if (blocks.length > 0) {
        used.push(kc);
        allPem.push(...blocks);
      }
    } catch (err) {
      // Empty keychain or permission refusal: skip; partial extraction is fine.
      console.warn(`[jarela/keychain] could not read ${kc}: ${(err as Error).message}`);
    }
  }

  // The same root commonly appears in System and SystemRootCertificates.
  const deduped = parseSecurityFindCertificate(allPem.join("\n"));

  if (deduped.length === 0) {
    return { error: "no certificates extracted from any keychain (security find-certificate returned empty)" };
  }

  const pemPath = join(getDataDir(), "system-ca.pem");
  const body =
    `# Jarela system trust bundle — generated from macOS keychains.\n` +
    `# Source keychains: ${used.join(", ")}\n` +
    `# ${deduped.length} unique certificates. Regenerate via the Proxy panel\n` +
    `# "Refresh trust store" button, or by re-running 'jarela install-service'.\n\n` +
    deduped.join("\n") +
    "\n";
  writeFileSync(pemPath, body, "utf8");
  // Not secret, but user-scoped state: match the SQLite file's 0600.
  try { chmodSync(pemPath, 0o600); } catch { /* best-effort */ }

  return {
    pemPath,
    certCount: deduped.length,
    source: "macos-keychain",
    keychains: used,
  };
}
