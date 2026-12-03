// Master key management for at-rest encryption (ADR-0005): the 32-byte
// AES-256-GCM key used by lib/crypto/envelope.ts. Primary storage is the OS
// keychain via @napi-rs/keyring, reached through a one-shot child process
// so the store API stays synchronous. When the keychain fails (headless
// Linux, locked keychain, missing native binary) the key lives in a 0600
// file at ${dataDir}/.secret-key — same threat model as a plaintext DB for
// filesystem readers, but the encrypt/decrypt path stays single-shape.

import { execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import {
  InvalidPinError,
  isWrappedKeyfile,
  unwrapMasterKey,
  wrapMasterKey,
} from "./pin-wrap";
import { getOrCreateGlobal } from "@/lib/utils/global-state";

const KEYCHAIN_SERVICE = "jarela";
const KEYCHAIN_ACCOUNT = "master-key.v1";
const KEYFILE_NAME = ".secret-key";
const WRAPPED_KEYFILE_NAME = ".secret-key.enc";

export type MasterKeySource = "keychain" | "keyfile" | "pin-wrapped-keyfile";
export type MasterKeyState = "unlocked" | "locked";
type MasterKeyStatus = { source: MasterKeySource; state: MasterKeyState };

export class MasterKeyLockedError extends Error {
  constructor() {
    super("master key is locked â€” call unlockMasterKey(pin) first");
    this.name = "MasterKeyLockedError";
  }
}

export { InvalidPinError };

// Pinned to globalThis: Next.js dev bundles proxy.ts and route handlers
// separately, and without shared state the proxy's gate and the routes
// would disagree about locked/unlocked.
type MasterKeyGlobals = {
  key: Buffer | null;
  source: MasterKeySource | null;
  state: MasterKeyState | null;
  dataDir: string | null;
  unlockListeners: Array<() => void>;
};
const _globals = getOrCreateGlobal<MasterKeyGlobals>("__jarelaMasterKey", () => ({
  key: null,
  source: null,
  state: null,
  dataDir: null,
  unlockListeners: [],
}));

function currentStatus(): MasterKeyStatus {
  return { source: _globals.source!, state: _globals.state! };
}

function setUnlockedKey(key: Buffer, source: MasterKeySource, label: string): MasterKeyStatus {
  _globals.key = key;
  if (key.length !== 32) throw new Error(`${label} wrong length: ${key.length}`);
  _globals.source = source;
  _globals.state = "unlocked";
  return currentStatus();
}

// Owner-only (0600) write; chmod again in case the file already existed.
function writePrivateFile(path: string, data: Buffer): void {
  writeFileSync(path, data, { mode: 0o600 });
  try { chmodSync(path, 0o600); } catch { /* */ }
}

/** Path of the PIN-wrapped keyfile; `caller` names the API in the not-initialized error. */
function wrappedKeyfilePath(caller: string): string {
  if (!_globals.dataDir) throw new Error(`initMasterKey() must run before ${caller}()`);
  return join(_globals.dataDir, WRAPPED_KEYFILE_NAME);
}

// Synchronously read or generate the master key (idempotent). Returns
// where the key lives so callers can warn about the keyfile fallback.
// Resolution order:
//   1. ${dataDir}/.secret-key.enc → PIN-wrapped (ADR-0063). Not decrypted:
//      state is "locked" and getMasterKey() throws until unlockMasterKey().
//   2. ${dataDir}/.secret-key → authoritative once present; switching key
//      source would orphan rows encrypted with it (no migration ships yet).
//   3. The OS keychain via keytar (child process).
//   4. A freshly generated keyfile.
export function initMasterKey(dataDir: string): MasterKeyStatus {
  if (_globals.source && _globals.state) return currentStatus();

  _globals.dataDir = dataDir;
  const wrappedPath = join(dataDir, WRAPPED_KEYFILE_NAME);
  const path = join(dataDir, KEYFILE_NAME);

  // 1) PIN-wrapped keyfile â€” stay locked until unlockMasterKey() runs.
  if (existsSync(wrappedPath)) {
    const buf = readFileSync(wrappedPath);
    if (!isWrappedKeyfile(buf)) {
      throw new Error(`malformed wrapped keyfile at ${wrappedPath}`);
    }
    _globals.source = "pin-wrapped-keyfile";
    _globals.state = "locked";
    return currentStatus();
  }

  // 2) Existing plaintext keyfile â€” authoritative.
  if (existsSync(path)) return setUnlockedKey(readFileSync(path), "keyfile", "keyfile");

  // 3) Try keychain via a one-shot child process so we can stay sync.
  try {
    return setUnlockedKey(Buffer.from(loadOrCreateViaKeychain(), "base64"), "keychain", "keychain key");
  } catch (err) {
    console.warn(
      `[jarela] keychain unavailable, falling back to keyfile: ${(err as Error).message}`,
    );
  }

  // 4) Fallback: generate a fresh keyfile.
  const key = randomBytes(32);
  writePrivateFile(path, key);
  return setUnlockedKey(key, "keyfile", "keyfile");
}

export function getMasterKey(): Buffer {
  if (_globals.state === "locked") {
    throw new MasterKeyLockedError();
  }
  if (!_globals.key) {
    throw new Error(
      "master key not initialized â€” initMasterKey() must run before any encrypted store access",
    );
  }
  return _globals.key;
}

export function getMasterKeySource(): MasterKeySource | null {
  return _globals.source;
}

export function getMasterKeyState(): MasterKeyState | null {
  return _globals.state;
}

export function isMasterKeyLocked(): boolean {
  return _globals.state === "locked";
}

// Run `cb` once the key is unlocked (immediately if it already is). Used to
// defer runCryptoMigration() and background jobs until the PIN is entered.
export function onMasterKeyUnlocked(cb: () => void): void {
  if (_globals.state === "unlocked") {
    runUnlockListener(cb);
    return;
  }
  _globals.unlockListeners.push(cb);
}

function runUnlockListener(cb: () => void): void {
  try { cb(); } catch (err) {
    console.warn("[jarela] onMasterKeyUnlocked callback threw:", err);
  }
}

// Decrypt the wrapped key with `pin`; throws when not locked and
// InvalidPinError on a wrong PIN.
export function unlockMasterKey(pin: string): void {
  if (_globals.state !== "locked") {
    throw new Error("master key is not locked");
  }
  const wrappedPath = wrappedKeyfilePath("unlockMasterKey");
  _globals.key = unwrapMasterKey(readFileSync(wrappedPath), pin);
  _globals.state = "unlocked";
  drainUnlockListeners();
}

// Check a PIN against the wrapped keyfile WITHOUT touching in-memory key
// state (screen-lock overlay: the key stays loaded). Throws without a
// wrapped keyfile, and InvalidPinError on a wrong PIN.
export function verifyPin(pin: string): void {
  const wrappedPath = wrappedKeyfilePath("verifyPin");
  if (_globals.source !== "pin-wrapped-keyfile") {
    throw new Error("no PIN-wrapped keyfile");
  }
  unwrapMasterKey(readFileSync(wrappedPath), pin).fill(0);
}

function drainUnlockListeners(): void {
  const listeners = _globals.unlockListeners.splice(0, _globals.unlockListeners.length);
  for (const cb of listeners) runUnlockListener(cb);
}

// Enable or change the PIN while unlocked. Changing requires currentPin,
// verified by unwrapping the existing blob. The new wrap is written
// atomically (tmp + rename), then the keyfile / keychain copy is removed.
export function setPin(args: { currentPin?: string; newPin: string }): void {
  if (_globals.state !== "unlocked" || !_globals.key) {
    throw new MasterKeyLockedError();
  }
  const wrappedPath = wrappedKeyfilePath("setPin");
  const keyfilePath = join(_globals.dataDir!, KEYFILE_NAME);

  if (_globals.source === "pin-wrapped-keyfile") {
    // Change-PIN flow: verify the current PIN by unwrapping the blob.
    // Throws InvalidPinError if wrong â€” propagate to the route.
    if (!args.currentPin) throw new Error("currentPin is required when PIN is already set");
    unwrapMasterKey(readFileSync(wrappedPath), args.currentPin);
  }

  const wrapped = wrapMasterKey(_globals.key, args.newPin);
  const tmp = `${wrappedPath}.tmp`;
  writePrivateFile(tmp, wrapped);
  renameSync(tmp, wrappedPath);
  try { chmodSync(wrappedPath, 0o600); } catch { /* */ }

  // Drop the prior key material so the wrapped file is the only path in.
  if (_globals.source === "keychain") {
    try { deleteFromKeychain(); } catch (err) {
      console.warn(`[jarela] setPin: failed to delete keychain entry: ${(err as Error).message}`);
    }
  }
  if (existsSync(keyfilePath)) {
    try { unlinkSync(keyfilePath); } catch (err) {
      console.warn(`[jarela] setPin: failed to remove legacy keyfile: ${(err as Error).message}`);
    }
  }

  _globals.source = "pin-wrapped-keyfile";
}

// Disable the PIN while unlocked: verify currentPin, move the key back to
// the keychain (or a plaintext keyfile), then delete the wrapped blob.
export function disablePin(currentPin: string): { source: MasterKeySource } {
  if (_globals.state !== "unlocked" || !_globals.key) {
    throw new MasterKeyLockedError();
  }
  if (_globals.source !== "pin-wrapped-keyfile") {
    throw new Error("PIN is not enabled");
  }
  const wrappedPath = wrappedKeyfilePath("disablePin");
  const keyfilePath = join(_globals.dataDir!, KEYFILE_NAME);

  // Verify currentPin by unwrap â€” throws InvalidPinError on mismatch.
  unwrapMasterKey(readFileSync(wrappedPath), currentPin);

  let nextSource: MasterKeySource = "keychain";
  try {
    writeToKeychain(_globals.key.toString("base64"));
  } catch (err) {
    console.warn(
      `[jarela] disablePin: keychain unavailable, writing keyfile: ${(err as Error).message}`,
    );
    writePrivateFile(keyfilePath, _globals.key);
    nextSource = "keyfile";
  }

  try { unlinkSync(wrappedPath); } catch (err) {
    console.warn(`[jarela] disablePin: failed to remove wrapped keyfile: ${(err as Error).message}`);
  }

  _globals.source = nextSource;
  return { source: nextSource };
}

// Test-only: reset module state so each test gets a fresh init.
export function __resetMasterKeyForTests(): void {
  _globals.key = null;
  _globals.source = null;
  _globals.state = null;
  _globals.dataDir = null;
  _globals.unlockListeners.length = 0;
}

// Run `body` in a one-shot child Node process with `keytar`, `SERVICE` and
// `ACCOUNT` in scope; returns its stdout. Synchronous from the caller's
// perspective. Capped at 10s in case keytar hangs (e.g. macOS prompt with
// no user).
function runKeychainScript(body: string, args: string[] = []): string {
  const script = `
    const keytar = require('@napi-rs/keyring/keytar');
    (async () => {
      const SERVICE = ${JSON.stringify(KEYCHAIN_SERVICE)};
      const ACCOUNT = ${JSON.stringify(KEYCHAIN_ACCOUNT)};
      ${body}
    })().catch((e) => {
      process.stderr.write(String(e && e.message ? e.message : e));
      process.exit(1);
    });
  `;
  return execFileSync(process.execPath, ["-e", script, ...args], {
    encoding: "utf8",
    cwd: process.cwd(),
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 10_000,
  });
}

// Read the existing keyring entry, or generate and store a new one, and
// return it base64-encoded.
function loadOrCreateViaKeychain(): string {
  return runKeychainScript(`
      let v = await keytar.getPassword(SERVICE, ACCOUNT);
      if (!v) {
        v = require('crypto').randomBytes(32).toString('base64');
        await keytar.setPassword(SERVICE, ACCOUNT, v);
      }
      process.stdout.write(v);
  `).trim();
}

function writeToKeychain(keyB64: string): void {
  runKeychainScript("await keytar.setPassword(SERVICE, ACCOUNT, process.argv[1]);", [keyB64]);
}

function deleteFromKeychain(): void {
  runKeychainScript("await keytar.deletePassword(SERVICE, ACCOUNT);");
}
