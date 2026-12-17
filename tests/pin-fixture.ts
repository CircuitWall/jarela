// Shared setup for the PIN-gated security route tests (ADR-0063, ADR-0155). Not a test file: Vitest does
// not collect it, the route tests import it. It never touches the OS keychain: both installs below are
// key files in temporary directories, so initMasterKey takes the keyfile path and not the keychain.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { wrapMasterKey } from "@/lib/crypto/pin-wrap";
import { __resetMasterKeyForTests, initMasterKey, unlockMasterKey } from "@/lib/crypto/master-key";
import { __resetPinRateLimitForTests } from "@/lib/auth/pin-rate-limit";

export const PIN = "135790";
export const WRONG_PIN = "000000";
export const SECRET = "A".repeat(43);
export const OTHER_SECRET = "B".repeat(43);
export const UNKNOWN_DEVICE_ID = "00000000-0000-4000-8000-000000000000";
export const ALICE = "alice@example.com";
export const BOB = "bob@example.com";

const LOOPBACK_HOST = "localhost:4312";

export function securityRequest(
  path: string,
  init: { method?: string; body?: unknown; headers?: Record<string, string>; host?: string } = {},
): Request {
  const { method = "POST", body, headers = {}, host = LOOPBACK_HOST } = init;
  const hasBody = body !== undefined;
  return new Request(`http://localhost:4312/api/v1/security/${path}`, {
    method,
    headers: { host, ...(hasBody ? { "content-type": "application/json" } : {}), ...headers },
    body: !hasBody ? undefined : typeof body === "string" ? body : JSON.stringify(body),
  });
}

/** A request as `tailscale serve` forwards it: the identity header set, or none for a loopback caller. */
export function as(identity: string | null, extra: Record<string, string> = {}): Record<string, string> {
  return identity === null ? extra : { "tailscale-user-login": identity, ...extra };
}

/** How the master key is set up: PIN-wrapped and unlocked, PIN-wrapped and locked, or no PIN at all. */
export type MasterKeyMode = "unlocked" | "locked" | "no-pin";

/**
 * Creates the temporary directories and key files and points JARELA_DB_DIR at a fresh database
 * directory. Call it at the top of the test file, BEFORE dynamically importing any route or store.
 */
export function createPinFixture(name: string) {
  const dbRoot = mkdtempSync(join(tmpdir(), `jarela-test-${name}-db-`));
  const plainRoot = mkdtempSync(join(tmpdir(), `jarela-test-${name}-plain-`));
  const pinRoot = mkdtempSync(join(tmpdir(), `jarela-test-${name}-pin-`));
  process.env.JARELA_DB_DIR = dbRoot;

  const masterKey = Buffer.alloc(32, 0x77);
  writeFileSync(join(plainRoot, ".secret-key"), masterKey);
  writeFileSync(join(pinRoot, ".secret-key.enc"), wrapMasterKey(masterKey, PIN));

  function installMasterKey(mode: MasterKeyMode): void {
    __resetMasterKeyForTests();
    initMasterKey(mode === "no-pin" ? plainRoot : pinRoot);
    if (mode === "unlocked") unlockMasterKey(PIN);
  }

  async function clearDevices(): Promise<void> {
    const { deleteSetting } = await import("@/lib/stores/app-settings-json");
    deleteSetting("security.devices");
  }

  return {
    dbRoot,
    plainRoot,
    pinRoot,
    installMasterKey,
    clearDevices,

    /**
     * The reset every test starts from. Order matters: opening the database initialises the master key
     * for the data directory (a plain, unlocked keyfile), so the database is opened first (clearDevices
     * reads and writes settings) and only then is the master-key state under test installed.
     */
    async reset(mode: MasterKeyMode = "unlocked"): Promise<void> {
      __resetPinRateLimitForTests();
      await clearDevices();
      installMasterKey(mode);
    },

    /** Enrols a device straight through the store and returns its id. */
    async enrolled(identity: string | null = ALICE, secret = SECRET, label = "Phone"): Promise<string> {
      const { enrolDevice } = await import("@/lib/stores/screen-unlock-devices");
      const result = enrolDevice({ label, secret, identity, maxDevices: 5 });
      if (!result.ok) throw new Error("expected enrol to succeed");
      return result.id;
    },

    async dispose(): Promise<void> {
      __resetMasterKeyForTests();
      const { closeDb } = await import("@/lib/db");
      closeDb();
      for (const dir of [dbRoot, plainRoot, pinRoot]) rmSync(dir, { recursive: true, force: true });
    },
  };
}
