// Master key management for at-rest encryption (ADR-0005).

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

// Owner-only (0600); chmod again in case the file already existed.
function writePrivateFile(path: string, data: Buffer): void {
  writeFileSync(path, data, { mode: 0o600 });
  try { chmodSync(path, 0o600); } catch { /* */ }
}

function wrappedKeyfilePath(caller: string): string {
  if (!_globals.dataDir) throw new Error(`initMasterKey() must run before ${caller}()`);
  return join(_globals.dataDir, WRAPPED_KEYFILE_NAME);
}

// Key source order: PIN-wrapped keyfile (ADR-0063), plaintext keyfile, OS keychain, new keyfile.
export function initMasterKey(dataDir: string): MasterKeyStatus {
  if (_globals.source && _globals.state) return currentStatus();

  _globals.dataDir = dataDir;
  const wrappedPath = join(dataDir, WRAPPED_KEYFILE_NAME);
  const path = join(dataDir, KEYFILE_NAME);

  if (existsSync(wrappedPath)) {
    const buf = readFileSync(wrappedPath);
    if (!isWrappedKeyfile(buf)) throw new Error(`malformed wrapped keyfile at ${wrappedPath}`);
    _globals.source = "pin-wrapped-keyfile";
    _globals.state = "locked";
    return currentStatus();
  }

  if (existsSync(path)) return setUnlockedKey(readFileSync(path), "keyfile", "keyfile");

  try {
    return setUnlockedKey(Buffer.from(loadOrCreateViaKeychain(), "base64"), "keychain", "keychain key");
  } catch (err) {
    console.warn(
      `[jarela] keychain unavailable, falling back to keyfile: ${(err as Error).message}`,
    );
  }

  const key = randomBytes(32);
  writePrivateFile(path, key);
  return setUnlockedKey(key, "keyfile", "keyfile");
}

export function getMasterKey(): Buffer {
  if (_globals.state === "locked") throw new MasterKeyLockedError();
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

export function unlockMasterKey(pin: string): void {
  if (_globals.state !== "locked") throw new Error("master key is not locked");
  const wrappedPath = wrappedKeyfilePath("unlockMasterKey");
  _globals.key = unwrapMasterKey(readFileSync(wrappedPath), pin);
  _globals.state = "unlocked";
  drainUnlockListeners();
}

export function verifyPin(pin: string): void {
  const wrappedPath = wrappedKeyfilePath("verifyPin");
  if (_globals.source !== "pin-wrapped-keyfile") throw new Error("no PIN-wrapped keyfile");
  unwrapMasterKey(readFileSync(wrappedPath), pin).fill(0);
}

function drainUnlockListeners(): void {
  const listeners = _globals.unlockListeners.splice(0, _globals.unlockListeners.length);
  for (const cb of listeners) runUnlockListener(cb);
}

export function setPin(args: { currentPin?: string; newPin: string }): void {
  if (_globals.state !== "unlocked" || !_globals.key) throw new MasterKeyLockedError();
  const wrappedPath = wrappedKeyfilePath("setPin");
  const keyfilePath = join(_globals.dataDir!, KEYFILE_NAME);

  if (_globals.source === "pin-wrapped-keyfile") {
    if (!args.currentPin) throw new Error("currentPin is required when PIN is already set");
    unwrapMasterKey(readFileSync(wrappedPath), args.currentPin);
  }

  const wrapped = wrapMasterKey(_globals.key, args.newPin);
  const tmp = `${wrappedPath}.tmp`;
  writePrivateFile(tmp, wrapped);
  renameSync(tmp, wrappedPath);
  try { chmodSync(wrappedPath, 0o600); } catch { /* */ }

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

export function disablePin(currentPin: string): { source: MasterKeySource } {
  if (_globals.state !== "unlocked" || !_globals.key) throw new MasterKeyLockedError();
  if (_globals.source !== "pin-wrapped-keyfile") throw new Error("PIN is not enabled");
  const wrappedPath = wrappedKeyfilePath("disablePin");
  const keyfilePath = join(_globals.dataDir!, KEYFILE_NAME);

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

export function __resetMasterKeyForTests(): void {
  _globals.key = null;
  _globals.source = null;
  _globals.state = null;
  _globals.dataDir = null;
  _globals.unlockListeners.length = 0;
}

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
